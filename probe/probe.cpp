// Prueba de concepto: Dahua Auto Register -> login -> video en vivo a archivos.
// Variables de entorno: DVR_USER, DVR_PASS, LISTEN_PORT (7000), CHANNEL (0), SECONDS (15), OUT_DIR (/out)
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <map>
#include <string>
#include <unistd.h>
#include "dhnetsdk.h"

static std::mutex mtx;
static bool pending = false;
static char devIp[64], devId[128];
static WORD devPort = 0;
static std::map<unsigned, FILE *> files;
static std::map<unsigned, unsigned long> bytes;
static std::string outDir;
static std::string tag;

static const char *env(const char *k, const char *d) { const char *v = getenv(k); return v && *v ? v : d; }

static void CALLBACK onDisconnect(LLONG, char *ip, LONG port, LDWORD) { printf("[sdk] desconectado %s:%ld\n", ip, port); fflush(stdout); }

static int CALLBACK onService(LLONG, char *ip, WORD port, LONG cmd, void *param, DWORD, LDWORD) {
    if (cmd == DH_DVR_SERIAL_RETURN) {
        std::lock_guard<std::mutex> g(mtx);
        if (!pending && devPort == 0) {
            snprintf(devIp, sizeof devIp, "%s", ip);
            snprintf(devId, sizeof devId, "%s", (char *)param);
            devPort = port;
            pending = true;
        }
        printf("[registro] id=%s desde %s:%u\n", (char *)param, ip, port);
    } else {
        printf("[registro] cmd=%ld desde %s:%u\n", cmd, ip, port);
    }
    fflush(stdout);
    return 0;
}

static void CALLBACK onData(LLONG, DWORD type, BYTE *buf, DWORD len, LLONG, LDWORD) {
    std::lock_guard<std::mutex> g(mtx);
    FILE *&f = files[type];
    if (!f) {
        std::string p = outDir + "/" + tag + "_type" + std::to_string(type) + ".bin";
        f = fopen(p.c_str(), "wb");
        printf("[video] nuevo tipo de dato %u -> %s\n", type, p.c_str());
        fflush(stdout);
    }
    if (f) fwrite(buf, 1, len, f);
    bytes[type] += len;
}

static bool play(LLONG login, int ch, DH_RealPlayType rt, EM_REAL_DATA_TYPE dt, const char *name, int secs) {
    { std::lock_guard<std::mutex> g(mtx); tag = name; }
    NET_IN_REALPLAY_BY_DATA_TYPE in = {}; in.dwSize = sizeof in;
    in.nChannelID = ch; in.rType = rt; in.emDataType = dt; in.cbRealDataEx = onData;
    NET_OUT_REALPLAY_BY_DATA_TYPE out = {}; out.dwSize = sizeof out;
    LLONG h = CLIENT_RealPlayByDataType(login, &in, &out, 10000);
    if (!h) { printf("[video] %s: fallo RealPlay, error=0x%x\n", name, CLIENT_GetLastError()); return false; }
    printf("[video] %s: reproduciendo %d s...\n", name, secs); fflush(stdout);
    sleep(secs);
    CLIENT_StopRealPlayEx(h);
    std::lock_guard<std::mutex> g(mtx);
    for (auto &kv : files) { if (kv.second) fclose(kv.second); printf("[video] %s tipo %u: %lu bytes\n", name, kv.first, bytes[kv.first]); }
    files.clear(); bytes.clear();
    fflush(stdout);
    return true;
}

int main() {
    setvbuf(stdout, nullptr, _IOLBF, 0);
    outDir = env("OUT_DIR", "/out");
    int port = atoi(env("LISTEN_PORT", "7000"));
    int ch = atoi(env("CHANNEL", "0"));
    int secs = atoi(env("SECONDS", "15"));
    const char *user = env("DVR_USER", "admin");
    const char *pass = getenv("DVR_PASS");
    if (!pass) { printf("Falta DVR_PASS\n"); return 1; }

    if (!CLIENT_Init(onDisconnect, 0)) { printf("CLIENT_Init fallo\n"); return 1; }
    LLONG srv = CLIENT_ListenServer((char *)"0.0.0.0", (WORD)port, 1000, onService, 0);
    if (!srv) { printf("ListenServer fallo, error=0x%x\n", CLIENT_GetLastError()); return 1; }
    printf("Escuchando registros en %d. Esperando DVR (max 120 s)...\n", port);

    for (int i = 0; i < 120 && !pending; i++) sleep(1);
    if (!pending) { printf("Ningun DVR se registro\n"); return 2; }

    NET_IN_LOGIN_WITH_HIGHLEVEL_SECURITY li = {}; li.dwSize = sizeof li;
    snprintf(li.szIP, sizeof li.szIP, "%s", devIp); li.nPort = devPort;
    snprintf(li.szUserName, sizeof li.szUserName, "%s", user);
    snprintf(li.szPassword, sizeof li.szPassword, "%s", pass);
    li.emSpecCap = EM_LOGIN_SPEC_CAP_SERVER_CONN; li.pCapParam = devId;
    NET_OUT_LOGIN_WITH_HIGHLEVEL_SECURITY lo = {}; lo.dwSize = sizeof lo;
    LLONG login = CLIENT_LoginWithHighLevelSecurity(&li, &lo);
    if (!login) { printf("[login] FALLO nError=%d lastError=0x%x\n", lo.nError, CLIENT_GetLastError()); return 3; }
    printf("[login] OK id=%s serie=%s canales=%d\n", devId, (char *)lo.stuDeviceInfo.sSerialNumber, lo.stuDeviceInfo.nChanNum);

    play(login, ch, DH_RType_Realplay_1, EM_REAL_DATA_TYPE_FLV_STREAM, "sub_flv", secs);
    play(login, ch, DH_RType_Realplay_0, EM_REAL_DATA_TYPE_FLV_STREAM, "main_flv", secs);

    CLIENT_Logout(login);
    CLIENT_StopListenServer(srv);
    CLIENT_Cleanup();
    printf("Listo\n");
    return 0;
}
