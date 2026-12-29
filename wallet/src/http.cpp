#include "http.h"
#include <windows.h>
#include <winhttp.h>
#include <string>

#pragma comment(lib, "winhttp.lib")

static std::wstring toWide(const std::string& s) {
    int len = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), -1, nullptr, 0);
    std::wstring ws(len, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.c_str(), -1, &ws[0], len);
    while (!ws.empty() && ws.back() == L'\0') ws.pop_back();
    return ws;
}

static bool parseUrl(const std::string& url, std::wstring& host, INTERNET_PORT& port, std::wstring& path) {
    std::wstring wurl = toWide(url);
    URL_COMPONENTS uc = {};
    uc.dwStructSize = sizeof(uc);
    wchar_t hostBuf[256] = {};
    wchar_t pathBuf[2048] = {};
    uc.lpszHostName = hostBuf;
    uc.dwHostNameLength = 256;
    uc.lpszUrlPath = pathBuf;
    uc.dwUrlPathLength = 2048;
    if (!WinHttpCrackUrl(wurl.c_str(), 0, 0, &uc)) return false;
    host = hostBuf;
    port = uc.nPort;
    path = pathBuf;
    return true;
}

static HttpResponse doRequest(const std::string& url, const std::string* postBody) {
    HttpResponse resp{0, ""};
    std::wstring host, path;
    INTERNET_PORT port;
    if (!parseUrl(url, host, port, path)) return resp;

    HINTERNET hSession = WinHttpOpen(L"RingCoinWallet/1.0",
        WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!hSession) return resp;

    WinHttpSetTimeouts(hSession, 10000, 10000, 10000, 10000);

    HINTERNET hConnect = WinHttpConnect(hSession, host.c_str(), port, 0);
    if (!hConnect) { WinHttpCloseHandle(hSession); return resp; }

    DWORD flags = (port == INTERNET_DEFAULT_HTTPS_PORT) ? WINHTTP_FLAG_SECURE : 0;
    HINTERNET hRequest = WinHttpOpenRequest(hConnect, postBody ? L"POST" : L"GET",
        path.c_str(), nullptr, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, flags);
    if (!hRequest) { WinHttpCloseHandle(hConnect); WinHttpCloseHandle(hSession); return resp; }

    if (postBody) {
        const wchar_t* headers = L"Content-Type: application/json\r\n";
        WinHttpSendRequest(hRequest, headers, -1,
            (LPVOID)postBody->data(), (DWORD)postBody->size(), (DWORD)postBody->size(), 0);
    } else {
        WinHttpSendRequest(hRequest, WINHTTP_NO_ADDITIONAL_HEADERS, 0,
            WINHTTP_NO_REQUEST_DATA, 0, 0, 0);
    }

    if (WinHttpReceiveResponse(hRequest, nullptr)) {
        DWORD statusCode = 0;
        DWORD statusSize = sizeof(statusCode);
        WinHttpQueryHeaders(hRequest,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            WINHTTP_HEADER_NAME_BY_INDEX, &statusCode, &statusSize, WINHTTP_NO_HEADER_INDEX);
        resp.status = statusCode;

        DWORD avail = 0;
        do {
            if (!WinHttpQueryDataAvailable(hRequest, &avail)) break;
            if (avail == 0) break;
            std::string chunk(avail, '\0');
            DWORD read = 0;
            if (!WinHttpReadData(hRequest, &chunk[0], avail, &read)) break;
            resp.body.append(chunk.data(), read);
        } while (avail > 0);
    }

    WinHttpCloseHandle(hRequest);
    WinHttpCloseHandle(hConnect);
    WinHttpCloseHandle(hSession);
    return resp;
}

HttpResponse httpGet(const std::string& url) {
    return doRequest(url, nullptr);
}

HttpResponse httpPostJson(const std::string& url, const std::string& json) {
    return doRequest(url, &json);
}