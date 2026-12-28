#pragma once
#include <string>

struct HttpResult {
    int status;
    std::string body;
};

HttpResult httpRequest(const std::string& method, const std::string& url, const std::string& body = "");
std::string urlEncode(const std::string& s);
std::string jsonEscape(const std::string& s);
std::string getQueryParam(const std::string& path, const std::string& key);