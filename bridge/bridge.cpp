// dahua-bridge: recibe el registro automático de los DVR Dahua (NetSDK) y expone
// cada canal como un stream HTTP (MPEG-TS o FLV) que consume go2rtc bajo demanda.
//
//   Registro de DVR:  TCP REGISTER_PORT (7000, publicado)
//   HTTP interno:     HTTP_PORT (8090, solo red de docker)
//     GET /status                               -> JSON con DVR conectados
//     GET /stream/<id>/<canal 1..N>/<sub|main>?fmt=ts|flv
//
// Credenciales: DVR_<ID>_USER / DVR_<ID>_PASS (ID en mayúsculas) o DVR_USER / DVR_PASS.
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdarg>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <deque>
#include <map>
#include <memory>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>

#include "dhnetsdk.h"

using namespace std::chrono_literals;

static void logf(const char *fmt, ...) {
    char ts[32];
    time_t t = time(nullptr);
    strftime(ts, sizeof ts, "%F %T", localtime(&t));
    va_list ap;
    va_start(ap, fmt);
    printf("%s ", ts);
    vprintf(fmt, ap);
    printf("\n");
    fflush(stdout);
    va_end(ap);
}

static std::string env(const std::string &k, const std::string &d = "") {
    const char *v = getenv(k.c_str());
    return v && *v ? v : d;
}

// ---------------------------------------------------------------- dispositivos
struct Device {
    std::string id, ip, serial;
    WORD port = 0;
    LLONG login = 0;
    int channels = 0;
    bool loggingIn = false;
    time_t retryAfter = 0;
    time_t since = 0;
    std::string lastError;
};
static std::mutex devMtx;
static std::map<std::string, Device> devices;

static std::string upper(std::string s) {
    for (auto &c : s) c = (c == '-') ? '_' : toupper((unsigned char)c);
    return s;
}

static void doLogin(std::string id) {
    std::string ip;
    WORD port;
    {
        std::lock_guard<std::mutex> g(devMtx);
        ip = devices[id].ip;
        port = devices[id].port;
    }
    std::string u = env("DVR_" + upper(id) + "_USER", env("DVR_USER", "admin"));
    std::string p = env("DVR_" + upper(id) + "_PASS", env("DVR_PASS"));

    NET_IN_LOGIN_WITH_HIGHLEVEL_SECURITY in = {};
    in.dwSize = sizeof in;
    snprintf(in.szIP, sizeof in.szIP, "%s", ip.c_str());
    in.nPort = port;
    snprintf(in.szUserName, sizeof in.szUserName, "%s", u.c_str());
    snprintf(in.szPassword, sizeof in.szPassword, "%s", p.c_str());
    in.emSpecCap = EM_LOGIN_SPEC_CAP_SERVER_CONN;
    char idbuf[128];
    snprintf(idbuf, sizeof idbuf, "%s", id.c_str());
    in.pCapParam = idbuf;
    NET_OUT_LOGIN_WITH_HIGHLEVEL_SECURITY out = {};
    out.dwSize = sizeof out;

    LLONG h = CLIENT_LoginWithHighLevelSecurity(&in, &out);
    std::lock_guard<std::mutex> g(devMtx);
    Device &d = devices[id];
    d.loggingIn = false;
    if (h) {
        d.login = h;
        d.channels = out.stuDeviceInfo.nChanNum;
        d.serial = (char *)out.stuDeviceInfo.sSerialNumber;
        d.since = time(nullptr);
        d.lastError.clear();
        logf("[login] %s OK (%s:%u) serie=%s canales=%d", id.c_str(), ip.c_str(), port, d.serial.c_str(), d.channels);
    } else {
        // nError 1 = contraseña, 2 = usuario: esperar mucho para no bloquear la cuenta del DVR
        bool cred = out.nError == 1 || out.nError == 2;
        d.retryAfter = time(nullptr) + (cred ? 1800 : 30);
        d.lastError = "login nError=" + std::to_string(out.nError);
        logf("[login] %s FALLO nError=%d lastError=0x%x; reintento en %ds", id.c_str(), out.nError,
             CLIENT_GetLastError(), cred ? 1800 : 30);
    }
}

static void CALLBACK onDisconnect(LLONG lLoginID, char *ip, LONG port, LDWORD) {
    std::lock_guard<std::mutex> g(devMtx);
    for (auto &kv : devices) {
        if (kv.second.login == lLoginID) {
            kv.second.login = 0;
            logf("[sdk] %s desconectado (%s:%ld)", kv.first.c_str(), ip, port);
            std::thread([lLoginID] { CLIENT_Logout(lLoginID); }).detach();
        }
    }
}

static int CALLBACK onService(LLONG, char *ip, WORD port, LONG cmd, void *param, DWORD, LDWORD) {
    if (cmd != DH_DVR_SERIAL_RETURN || !param) return 0;
    std::string id = (char *)param;
    if (id.empty() || id.size() > 64) return 0;
    std::lock_guard<std::mutex> g(devMtx);
    Device &d = devices[id];
    d.id = id;
    d.ip = ip;
    d.port = port;
    if (d.login == 0 && !d.loggingIn && time(nullptr) >= d.retryAfter) {
        d.loggingIn = true;
        logf("[registro] %s desde %s:%u, iniciando sesion", id.c_str(), ip, port);
        std::thread(doLogin, id).detach();
    }
    return 0;
}

// ---------------------------------------------------------------- streams
struct Stream {
    std::mutex m;
    std::condition_variable cv;
    std::deque<std::string> q;
    size_t bytes = 0;
    bool overflow = false;
};
static std::mutex strMtx;
static std::map<uint64_t, std::shared_ptr<Stream>> streams;
static std::atomic<uint64_t> nextStream{1};

static void CALLBACK onData(LLONG, DWORD type, BYTE *buf, DWORD len, LLONG, LDWORD user) {
    if (type < 1000 || !len) return;  // 0 = flujo privado de Dahua; >=1000 = convertido (TS/FLV)
    std::shared_ptr<Stream> s;
    {
        std::lock_guard<std::mutex> g(strMtx);
        auto it = streams.find((uint64_t)user);
        if (it == streams.end()) return;
        s = it->second;
    }
    std::lock_guard<std::mutex> g(s->m);
    if (s->bytes > 16 * 1024 * 1024) { s->overflow = true; s->cv.notify_one(); return; }
    s->q.emplace_back((const char *)buf, len);
    s->bytes += len;
    s->cv.notify_one();
}

// ---------------------------------------------------------------- http
static bool sendAll(int fd, const char *p, size_t n) {
    while (n) {
        ssize_t w = send(fd, p, n, MSG_NOSIGNAL);
        if (w <= 0) return false;
        p += w;
        n -= (size_t)w;
    }
    return true;
}

static void reply(int fd, int code, const char *status, const std::string &ctype, const std::string &body) {
    std::ostringstream o;
    o << "HTTP/1.1 " << code << " " << status << "\r\nContent-Type: " << ctype
      << "\r\nContent-Length: " << body.size() << "\r\nConnection: close\r\n\r\n" << body;
    std::string s = o.str();
    sendAll(fd, s.data(), s.size());
}

static std::string jsonEsc(const std::string &s) {
    std::string o;
    for (char c : s) {
        if (c == '"' || c == '\\') o += '\\';
        if ((unsigned char)c >= 0x20) o += c;
    }
    return o;
}

static void handleStatus(int fd) {
    std::ostringstream o;
    o << "{\"devices\":[";
    std::lock_guard<std::mutex> g(devMtx);
    bool first = true;
    for (auto &kv : devices) {
        const Device &d = kv.second;
        o << (first ? "" : ",") << "{\"id\":\"" << jsonEsc(d.id) << "\",\"online\":" << (d.login ? "true" : "false")
          << ",\"channels\":" << d.channels << ",\"serial\":\"" << jsonEsc(d.serial) << "\",\"ip\":\""
          << jsonEsc(d.ip) << "\",\"since\":" << d.since << ",\"error\":\"" << jsonEsc(d.lastError) << "\"}";
        first = false;
    }
    o << "]}";
    reply(fd, 200, "OK", "application/json", o.str());
}

static void handleStream(int fd, const std::string &id, int ch, bool sub, bool flv) {
    LLONG login;
    int channels;
    {
        std::lock_guard<std::mutex> g(devMtx);
        auto it = devices.find(id);
        login = it == devices.end() ? 0 : it->second.login;
        channels = it == devices.end() ? 0 : it->second.channels;
    }
    if (!login) return reply(fd, 503, "Service Unavailable", "text/plain", "dvr offline\n");
    if (ch < 1 || ch > channels) return reply(fd, 404, "Not Found", "text/plain", "canal invalido\n");

    auto s = std::make_shared<Stream>();
    uint64_t key = nextStream++;
    {
        std::lock_guard<std::mutex> g(strMtx);
        streams[key] = s;
    }
    NET_IN_REALPLAY_BY_DATA_TYPE in = {};
    in.dwSize = sizeof in;
    in.nChannelID = ch - 1;
    in.rType = sub ? DH_RType_Realplay_1 : DH_RType_Realplay_0;
    in.emDataType = flv ? EM_REAL_DATA_TYPE_FLV_STREAM : EM_REAL_DATA_TYPE_TS;
    in.cbRealDataEx = onData;
    in.dwUser = (LDWORD)key;
    NET_OUT_REALPLAY_BY_DATA_TYPE out = {};
    out.dwSize = sizeof out;
    LLONG h = CLIENT_RealPlayByDataType(login, &in, &out, 10000);
    if (!h) {
        { std::lock_guard<std::mutex> g(strMtx); streams.erase(key); }
        logf("[stream] %s/%d/%s fallo RealPlay 0x%x", id.c_str(), ch, sub ? "sub" : "main", CLIENT_GetLastError());
        return reply(fd, 502, "Bad Gateway", "text/plain", "realplay fallo\n");
    }
    logf("[stream] %s/%d/%s abierto (%s)", id.c_str(), ch, sub ? "sub" : "main", flv ? "flv" : "ts");

    std::string hdr = std::string("HTTP/1.1 200 OK\r\nContent-Type: ") + (flv ? "video/x-flv" : "video/mpeg") +
                      "\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
    bool ok = sendAll(fd, hdr.data(), hdr.size());
    auto lastData = std::chrono::steady_clock::now();
    unsigned long long total = 0;
    while (ok) {
        std::deque<std::string> batch;
        {
            std::unique_lock<std::mutex> l(s->m);
            s->cv.wait_for(l, 1s, [&] { return !s->q.empty() || s->overflow; });
            if (s->overflow) { logf("[stream] cliente lento, cerrando"); break; }
            batch.swap(s->q);
            s->bytes = 0;
        }
        if (batch.empty()) {
            if (std::chrono::steady_clock::now() - lastData > 20s) { logf("[stream] sin datos 20s, cerrando"); break; }
            // detectar cliente desconectado
            char c;
            if (recv(fd, &c, 1, MSG_PEEK | MSG_DONTWAIT) == 0) break;
            continue;
        }
        lastData = std::chrono::steady_clock::now();
        for (auto &b : batch) {
            if (!(ok = sendAll(fd, b.data(), b.size()))) break;
            total += b.size();
        }
    }
    { std::lock_guard<std::mutex> g(strMtx); streams.erase(key); }
    CLIENT_StopRealPlayEx(h);
    logf("[stream] %s/%d/%s cerrado (%llu KB)", id.c_str(), ch, sub ? "sub" : "main", total / 1024);
}

static void handleConn(int fd) {
    timeval tv{10, 0};
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
    std::string req;
    char buf[2048];
    while (req.find("\r\n\r\n") == std::string::npos && req.size() < 8192) {
        ssize_t n = recv(fd, buf, sizeof buf, 0);
        if (n <= 0) { close(fd); return; }
        req.append(buf, n);
    }
    tv = {0, 0};
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);

    std::istringstream rl(req.substr(0, req.find("\r\n")));
    std::string method, target;
    rl >> method >> target;
    std::string path = target.substr(0, target.find('?'));
    std::string query = target.find('?') == std::string::npos ? "" : target.substr(target.find('?') + 1);

    if (method != "GET") reply(fd, 405, "Method Not Allowed", "text/plain", "");
    else if (path == "/status") handleStatus(fd);
    else if (path.rfind("/stream/", 0) == 0) {
        // /stream/<id>/<ch>/<sub|main>
        std::string rest = path.substr(8), id, chs, kind;
        std::istringstream ps(rest);
        std::getline(ps, id, '/');
        std::getline(ps, chs, '/');
        std::getline(ps, kind, '/');
        int ch = atoi(chs.c_str());
        if (id.empty() || (kind != "sub" && kind != "main")) reply(fd, 400, "Bad Request", "text/plain", "ruta\n");
        else handleStream(fd, id, ch, kind == "sub", query.find("fmt=flv") != std::string::npos);
    } else reply(fd, 404, "Not Found", "text/plain", "");
    close(fd);
}

int main() {
    setvbuf(stdout, nullptr, _IOLBF, 0);
    int regPort = atoi(env("REGISTER_PORT", "7000").c_str());
    int httpPort = atoi(env("HTTP_PORT", "8090").c_str());

    if (!CLIENT_Init(onDisconnect, 0)) { logf("CLIENT_Init fallo"); return 1; }
    LLONG srv = CLIENT_ListenServer((char *)"0.0.0.0", (WORD)regPort, 1000, onService, 0);
    if (!srv) { logf("ListenServer fallo 0x%x", CLIENT_GetLastError()); return 1; }
    logf("Registro de DVR en :%d", regPort);

    int ls = socket(AF_INET, SOCK_STREAM, 0);
    int one = 1;
    setsockopt(ls, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    sockaddr_in a{};
    a.sin_family = AF_INET;
    a.sin_port = htons(httpPort);
    a.sin_addr.s_addr = INADDR_ANY;
    if (bind(ls, (sockaddr *)&a, sizeof a) || listen(ls, 64)) { logf("bind HTTP fallo"); return 1; }
    logf("HTTP interno en :%d", httpPort);
    for (;;) {
        int fd = accept(ls, nullptr, nullptr);
        if (fd >= 0) std::thread(handleConn, fd).detach();
    }
}
