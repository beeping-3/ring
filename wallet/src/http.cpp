#include "http.h"
#include <windows.h>
#include <winhttp.h>
#include <vector>

namespace {

std::wstring toWide(const std::string& s) {
    if (s.empty()) return {};
    int len = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
    if (len <= 0) return {};
    std::wstring ws(static_cast<size_t>(len), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), &ws[0], len);
    return ws;
}

bool parseUrl(const std::string& url, std::wstring& host, INTERNET_PORT& port, std::wstring& path, bool& isHttps) {
    std::wstring wurl = toWide(url);
    if (wurl.empty()) return false;

    URL_COMPONENTS uc{};
    uc.dwStructSize = sizeof(uc);
    std::vector<wchar_t> hostBuf(256, L'\0');
    std::vector<wchar_t> pathBuf(4096, L'\0');
    uc.lpszHostName = hostBuf.data();
    uc.dwHostNameLength = static_cast<DWORD>(hostBuf.size());
    uc.lpszUrlPath = pathBuf.data();
    uc.dwUrlPathLength = static_cast<DWORD>(pathBuf.size());

    if (!WinHttpCrackUrl(wurl.c_str(), 0, 0, &uc)) return false;

    host.assign(uc.lpszHostName, uc.dwHostNameLength);
    port = uc.nPort;
    isHttps = (uc.nScheme == INTERNET_SCHEME_HTTPS);
    if (uc.dwUrlPathLength == 0) {
        path = L"/";
    } else {
        path.assign(uc.lpszUrlPath, uc.dwUrlPathLength);
    }
    if (uc.dwExtraInfoLength > 0) {
        path.append(uc.lpszExtraInfo, uc.dwExtraInfoLength);
    }
    return !host.empty();
}

HttpResponse doRequest(const std::string& url, const std::string* postBody) {
    HttpResponse resp{};
    std::wstring host, path;
    INTERNET_PORT port = 0;
    bool isHttps = false;
    if (!parseUrl(url, host, port, path, isHttps)) return resp;

    HINTERNET hSession = WinHttpOpen(
        L"RingCoinWallet/2.0",
        WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
        WINHTTP_NO_PROXY_NAME,
        WINHTTP_NO_PROXY_BYPASS,
        0
    );
    if (!hSession) return resp;

    WinHttpSetTimeouts(hSession, 4000, 4000, 8000, 8000);

    HINTERNET hConnect = WinHttpConnect(hSession, host.c_str(), port, 0);
    if (!hConnect) {
        WinHttpCloseHandle(hSession);
        return resp;
    }

    DWORD flags = isHttps ? WINHTTP_FLAG_SECURE : 0;
    HINTERNET hRequest = WinHttpOpenRequest(
        hConnect,
        postBody ? L"POST" : L"GET",
        path.c_str(),
        nullptr,
        WINHTTP_NO_REFERER,
        WINHTTP_DEFAULT_ACCEPT_TYPES,
        flags
    );
    if (!hRequest) {
        WinHttpCloseHandle(hConnect);
        WinHttpCloseHandle(hSession);
        return resp;
    }

    BOOL sent = FALSE;
    if (postBody) {
        const wchar_t* headers = L"Content-Type: application/json\r\n";
        sent = WinHttpSendRequest(
            hRequest,
            headers,
            static_cast<DWORD>(-1),
            const_cast<char*>(postBody->data()),
            static_cast<DWORD>(postBody->size()),
            static_cast<DWORD>(postBody->size()),
            0
        );
    } else {
        sent = WinHttpSendRequest(
            hRequest,
            WINHTTP_NO_ADDITIONAL_HEADERS,
            0,
            WINHTTP_NO_REQUEST_DATA,
            0,
            0,
            0
        );
    }

    if (sent && WinHttpReceiveResponse(hRequest, nullptr)) {
        DWORD statusCode = 0;
        DWORD statusSize = sizeof(statusCode);
        if (WinHttpQueryHeaders(
                hRequest,
                WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                WINHTTP_HEADER_NAME_BY_INDEX,
                &statusCode,
                &statusSize,
                WINHTTP_NO_HEADER_INDEX)) {
            resp.status = static_cast<long>(statusCode);
        }

        DWORD avail = 0;
        do {
            if (!WinHttpQueryDataAvailable(hRequest, &avail) || avail == 0) break;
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

}

HttpResponse httpGet(const std::string& url) {
    return doRequest(url, nullptr);
}

HttpResponse httpPostJson(const std::string& url, const std::string& json) {
    return doRequest(url, &json);
}
