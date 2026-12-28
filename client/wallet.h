#pragma once
#include <string>
#include <mutex>

struct KeyPair {
    std::string privHex;
    std::string pubHex;
    std::string address;
};

struct Wallet {
    std::string privHex;
    std::string pubHex;
    std::string address;
    bool loaded = false;
};

KeyPair generateKeyPair();
void saveWallet(const Wallet& w);
bool loadWallet(Wallet& w);
void logLine(const std::string& tag, const std::string& msg);

extern Wallet gWallet;
extern std::string gNodeUrl;
extern int gUiPort;
extern bool gNoBrowser;