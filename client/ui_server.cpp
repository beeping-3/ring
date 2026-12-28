#include "ui_server.h"
#include "net.h"
#include "wallet.h"
#include "chain.h"
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <shellapi.h>
#include <fstream>
#include <sstream>
#include <thread>
#include <cstring>

static std::string readFileContent(const std::string& path) {
    std::ifstream f(path, std::ios::binary);
    if (!f) return "";
    return std::string((std::istreambuf_iterator<char>(f)), std::istreambuf_iterator<char>());
}

static void sendHttpResponse(SOCKET client, int status, const std::string& contentType,
    const std::string& body, const std::string& extraHeaders = "") {
    std::ostringstream resp;
    std::string statusText = (status == 200) ? "OK" : (status == 404 ? "Not Found" : "Error");
    resp << "HTTP/1.1 " << status << " " << statusText << "\r\n";
    resp << "Content-Type: " << contentType << "\r\n";
    resp << "Content-Length: " << body.size() << "\r\n";
    resp << "Access-Control-Allow-Origin: *\r\n";
    resp << "Connection: close\r\n";
    if (!extraHeaders.empty()) resp << extraHeaders;
    resp << "\r\n" << body;
    std::string s = resp.str();
    send(client, s.c_str(), (int)s.size(), 0);
}

static std::string readBodyWithLength(SOCKET client, const std::string& request, char* buf, int bufSize) {
    size_t bodyPos = request.find("\r\n\r\n");
    std::string body = (bodyPos != std::string::npos) ? request.substr(bodyPos + 4) : "";
    size_t clPos = request.find("Content-Length:");
    if (clPos != std::string::npos) {
        size_t clEnd = request.find("\r\n", clPos);
        int cl = atoi(request.substr(clPos + 15, clEnd - clPos - 15).c_str());
        while ((int)body.size() < cl) {
            int more = recv(client, buf, bufSize - 1, 0);
            if (more <= 0) break;
            buf[more] = 0;
            body += buf;
        }
    }
    return body;
}

static std::string extractJsonString(const std::string& body, const std::string& k) {
    std::string pat = "\"" + k + "\":\"";
    size_t p = body.find(pat);
    if (p == std::string::npos) return "";
    p += pat.size();
    std::string val;
    while (p < body.size() && body[p] != '"') {
        if (body[p] == '\\' && p + 1 < body.size()) {
            p++;
            if (body[p] == 'n') val += '\n';
            else if (body[p] == 't') val += '\t';
            else if (body[p] == 'r') val += '\r';
            else val += body[p];
        } else val += body[p];
        p++;
    }
    return val;
}

static void handleUiClient(SOCKET client) {
    std::string request; char buf[8192];
    int n = recv(client, buf, sizeof(buf) - 1, 0);
    if (n <= 0) { closesocket(client); return; }
    buf[n] = 0; request = buf;
    std::string method = request.substr(0, request.find(' '));
    std::string fullPath = request.substr(request.find(' ') + 1);
    fullPath = fullPath.substr(0, fullPath.find(' '));

    if (fullPath == "/" || fullPath == "/index.html") {
        std::string html = readFileContent("main.html");
        if (html.empty()) sendHttpResponse(client, 404, "text/plain", "main.html not found");
        else sendHttpResponse(client, 200, "text/html; charset=utf-8", html);
        closesocket(client); return;
    }
    if (fullPath == "/local/network") {
        sendHttpResponse(client, 200, "application/json", buildNetworkJson());
        closesocket(client); return;
    }
    if (fullPath == "/local/mycoins") {
        sendHttpResponse(client, 200, "application/json", buildMyCoinsJson());
        closesocket(client); return;
    }
    if (fullPath == "/local/wallet") {
        std::ostringstream o;
        o << "{\"address\":\"" << jsonEscape(gWallet.address) << "\",\"publicKey\":\"" << jsonEscape(gWallet.pubHex) << "\"}";
        sendHttpResponse(client, 200, "application/json", o.str());
        closesocket(client); return;
    }
    if (fullPath.rfind("/local/coin/", 0) == 0) {
        sendHttpResponse(client, 200, "application/json", buildCoinDetailJson(fullPath.substr(12)));
        closesocket(client); return;
    }
    if (fullPath.rfind("/local/open?", 0) == 0) {
        sendHttpResponse(client, 200, "application/json", buildOpenJson(getQueryParam(fullPath, "coinId")));
        closesocket(client); return;
    }
    if (fullPath.rfind("/local/export?", 0) == 0) {
        std::string coinId = getQueryParam(fullPath, "coinId");
        std::string ring = handleExportRing(coinId);
        std::string extra = "Content-Disposition: attachment; filename=\"" + coinId + ".ring\"\r\n";
        sendHttpResponse(client, 200, "application/json", ring, extra);
        closesocket(client); return;
    }
    if (fullPath == "/local/mint" && method == "POST") {
        std::string body = readBodyWithLength(client, request, buf, sizeof(buf));
        std::string title = extractJsonString(body, "title");
        std::string content = extractJsonString(body, "content");
        std::string coinId, err;
        bool ok = mintCoin(title, content, coinId, err);
        std::ostringstream o;
        if (ok) o << "{\"ok\":true,\"coinId\":\"" << jsonEscape(coinId) << "\"}";
        else o << "{\"ok\":false,\"error\":\"" << jsonEscape(err) << "\"}";
        sendHttpResponse(client, 200, "application/json", o.str());
        closesocket(client); return;
    }
    if (fullPath == "/local/transfer" && method == "POST") {
        std::string body = readBodyWithLength(client, request, buf, sizeof(buf));
        std::string coinId = extractJsonString(body, "coinId");
        std::string recipient = extractJsonString(body, "recipient");
        std::string secret = extractJsonString(body, "secret");
        std::string title = extractJsonString(body, "title");
        std::string err;
        bool ok = transferCoin(coinId, recipient, secret, title, err);
        std::ostringstream o;
        if (ok) o << "{\"ok\":true}";
        else o << "{\"ok\":false,\"error\":\"" << jsonEscape(err) << "\"}";
        sendHttpResponse(client, 200, "application/json", o.str());
        closesocket(client); return;
    }
    if (fullPath == "/local/verify" && method == "POST") {
        std::string body = readBodyWithLength(client, request, buf, sizeof(buf));
        sendHttpResponse(client, 200, "application/json", handleVerifyRing(body));
        closesocket(client); return;
    }
    sendHttpResponse(client, 404, "text/plain", "not found");
    closesocket(client);
}

void uiServerLoop() {
    WSADATA wsa;
    if (WSAStartup(MAKEWORD(2,2), &wsa) != 0) { logLine("[UI]", "WSAStartup failed"); return; }
    SOCKET server = socket(AF_INET, SOCK_STREAM, 0);
    if (server == INVALID_SOCKET) { logLine("[UI]", "socket failed"); return; }
    int opt = 1;
    setsockopt(server, SOL_SOCKET, SO_REUSEADDR, (char*)&opt, sizeof(opt));
    sockaddr_in addr; memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = htons(gUiPort);
    if (bind(server, (sockaddr*)&addr, sizeof(addr)) == SOCKET_ERROR) {
        logLine("[UI]", "bind failed on port " + std::to_string(gUiPort));
        closesocket(server); return;
    }
    listen(server, 16);
    logLine("[UI]", "Local bridge on http://127.0.0.1:" + std::to_string(gUiPort));
    if (!gNoBrowser) {
        std::string url = "http://127.0.0.1:" + std::to_string(gUiPort) + "/";
        ShellExecuteA(nullptr, "open", url.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
        logLine("[UI]", "Opened browser: " + url);
    }
    while (true) {
        SOCKET client = accept(server, nullptr, nullptr);
        if (client == INVALID_SOCKET) continue;
        std::thread(handleUiClient, client).detach();
    }
}