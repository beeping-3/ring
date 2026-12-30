#pragma once
#include <string>

struct HttpResponse {
    long status = 0;
    std::string body;
};

HttpResponse httpGet(const std::string& url);
HttpResponse httpPostJson(const std::string& url, const std::string& json);
