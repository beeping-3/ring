#include "net.h"
#include <winsock2.h>
#include <ws2tcpip.h>
#include <sstream>
#include <cstring>
#include <cstdlib>
#include <cctype>
#include <iomanip>

std::string urlEncode(const std::string& s) {
    std::ostringstream oss;
    for (unsigned char c : s) {
        if (isalnum(c) || c == '-' || c == '_' || c == '.' || c == '~') oss << c;
        else oss << '%' << std::hex << std::uppercase << (int)c << std::nouppercase << std::dec;
    }
    return oss.str();
}

std::string jsonEscape(const std::string& s) {
    std::string out;
    for (char c : s) {
        if (c == '"') out += "\\\"";
        else if (c == '\\') out += "\\\\";
        else if (c == '\n') out += "\\n";
        else if (c == '\r') out += "\\r";
        else if (c == '\t') out += "\\t";
        else out += c;
    }
    return out;
}

std::string getQueryParam(const std::string& path, const std::string& key) {
    size_t q = path.find('?');
    if (q == std::string::npos) return "";
    std::string qs = path.substr(q + 1);
    size_t pos = 0;
    while (pos < qs.size()) {
        size_t amp = qs.find('&', pos);
        std::string pair = (amp == std::string::npos) ? qs.substr(pos) : qs.substr(pos, amp - pos);
        size_t eq = pair.find('=');
        if (eq != std::string::npos) {
            std::string k = pair.substr(0, eq);
            if (k == key) {
                std::string v = pair.substr(eq + 1);
                std::string out;
                for (size_t i = 0; i < v.size(); i++) {
                    if (v[i] == '%' && i + 2 < v.size()) {
                        char hex[3] = {v[i+1], v[i+2], 0};
                        out += (char)strtol(hex, nullptr, 16);
                        i += 2;
                    } else if (v[i] == '+') out += ' ';
                    else out += v[i];
                }
                return out;
            }
        }
        if (amp == std::string::npos) break;
        pos = amp + 1;
    }
    return "";
}

static std::string decodeChunked(const std::string& body) {
    std::string decoded;
    size_t p = 0;
    while (p < body.size()) {
        size_t lineEnd = body.find("\r\n", p);
        if (lineEnd == std::string::npos) break;
        std::string sizeStr = body.substr(p, lineEnd - p);
        size_t semi = sizeStr.find(';');
        if (semi != std::string::npos) sizeStr = sizeStr.substr(0, semi);
        while (!sizeStr.empty() && (sizeStr.back() == ' ' || sizeStr.back() == '\t')) sizeStr.pop_back();
        if (sizeStr.empty()) break;
        size_t chunkSize = 0;
        std::istringstream iss(sizeStr);
        iss >> std::hex >> chunkSize;
        if (chunkSize == 0) break;
        p = lineEnd + 2;
        if (p + chunkSize > body.size()) break;
        decoded += body.substr(p, chunkSize);
        p += chunkSize;
        if (p + 2 <= body.size() && body[p] == '\r' && body[p+1] == '\n') p += 2;
    }
    return decoded;
}

HttpResult httpRequest(const std::string& method, const std::string& url, const std::string& body) {
    HttpResult result; result.status = 0;
    std::string host, port, path;
    size_t schemePos = url.find("://");
    if (schemePos == std::string::npos) return result;
    size_t hostStart = schemePos + 3;
    size_t slashPos = url.find('/', hostStart);
    std::string hostPort;
    if (slashPos == std::string::npos) { hostPort = url.substr(hostStart); path = "/"; }
    else { hostPort = url.substr(hostStart, slashPos - hostStart); path = url.substr(slashPos); }
    size_t colonPos = hostPort.find(':');
    if (colonPos == std::string::npos) { host = hostPort; port = "80"; }
    else { host = hostPort.substr(0, colonPos); port = hostPort.substr(colonPos + 1); }

    WSADATA wsa;
    if (WSAStartup(MAKEWORD(2,2), &wsa) != 0) return result;
    SOCKET sock = socket(AF_INET, SOCK_STREAM, 0);
    if (sock == INVALID_SOCKET) { WSACleanup(); return result; }
    struct addrinfo hints; memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_INET; hints.ai_socktype = SOCK_STREAM;
    struct addrinfo* addr = nullptr;
    if (getaddrinfo(host.c_str(), port.c_str(), &hints, &addr) != 0) {
        closesocket(sock); WSACleanup(); return result;
    }
    if (connect(sock, addr->ai_addr, (int)addr->ai_addrlen) != 0) {
        freeaddrinfo(addr); closesocket(sock); WSACleanup(); return result;
    }
    freeaddrinfo(addr);
    std::ostringstream req;
    req << method << " " << path << " HTTP/1.1\r\n";
    req << "Host: " << host << ":" << port << "\r\n";
    req << "Connection: close\r\n";
    req << "Content-Type: application/json\r\n";
    req << "Content-Length: " << body.size() << "\r\n";
    req << "\r\n" << body;
    std::string reqStr = req.str();
    send(sock, reqStr.c_str(), (int)reqStr.size(), 0);
    std::string response; char buf[4096]; int n;
    while ((n = recv(sock, buf, sizeof(buf), 0)) > 0) response.append(buf, n);
    closesocket(sock); WSACleanup();
    size_t hdrEnd = response.find("\r\n\r\n");
    if (hdrEnd == std::string::npos) return result;
    std::string headers = response.substr(0, hdrEnd);
    std::string statusLine = headers.substr(0, headers.find("\r\n"));
    size_t sp1 = statusLine.find(' ');
    if (sp1 != std::string::npos) {
        size_t sp2 = statusLine.find(' ', sp1 + 1);
        result.status = atoi(statusLine.substr(sp1 + 1, sp2 - sp1 - 1).c_str());
    }
    result.body = response.substr(hdrEnd + 4);
    std::string lowerHeaders = headers;
    for (auto& c : lowerHeaders) c = (char)tolower((unsigned char)c);
    if (lowerHeaders.find("transfer-encoding: chunked") != std::string::npos) {
        result.body = decodeChunked(result.body);
    }
    return result;
}