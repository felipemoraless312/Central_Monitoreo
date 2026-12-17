# Contexto de build: raíz del proyecto (necesita ./sdk con Bin/ e Include/ del NetSDK Linux64)
FROM gcc:14 AS build
WORKDIR /src
COPY sdk/Include /sdk/Include
COPY sdk/Bin /sdk/Bin
COPY bridge/bridge.cpp .
RUN g++ -O2 -std=c++17 -I/sdk/Include/Common bridge.cpp -L/sdk/Bin -ldhnetsdk -lpthread \
    -static-libstdc++ -static-libgcc -Wl,-rpath,/opt/sdk -o /bridge

FROM debian:trixie-slim
RUN useradd -r -u 10001 bridge
COPY --from=build /sdk/Bin /opt/sdk
COPY --from=build /bridge /usr/local/bin/bridge
ENV TZ=America/Mexico_City
USER bridge
EXPOSE 7000 8090
CMD ["/usr/local/bin/bridge"]
