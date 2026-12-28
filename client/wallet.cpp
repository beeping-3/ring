#include "wallet.h"
#include "crypto.h"
#include <fstream>
#include <iostream>
#include <mutex>

Wallet gWallet;
std::string gNodeUrl = "http://127.0.0.1:3000";
int gUiPort = 8080;
bool gNoBrowser = false;
static std::mutex gLogMutex;

void logLine(const std::string& tag, const std::string& msg) {
    std::lock_guard<std::mutex> lk(gLogMutex);
    std::cout << tag << " " << msg << std::endl;
}

KeyPair generateKeyPair() {
    KeyPair kp;
    kp.privHex = randomHex(32);
    kp.pubHex = derivePublicFromPrivate(kp.privHex);
    kp.address = deriveAddressFromPublic(kp.pubHex);
    return kp;
}

void saveWallet(const Wallet& w) {
    std::ofstream f("wallet.json");
    f << "{\"privateKey\":\"" << w.privHex << "\",\"publicKey\":\"" << w.pubHex
      << "\",\"address\":\"" << w.address << "\"}";
    f.close();
}

bool loadWallet(Wallet& w) {
    std::ifstream f("wallet.json");
    if (!f) return false;
    std::string content((std::istreambuf_iterator<char>(f)), std::istreambuf_iterator<char>());
    auto extract = [&](const std::string& key) -> std::string {
        std::string pat = "\"" + key + "\":\"";
        size_t pos = content.find(pat);
        if (pos == std::string::npos) return "";
        pos += pat.size();
        size_t end = content.find("\"", pos);
        if (end == std::string::npos) return "";
        return content.substr(pos, end - pos);
    };
    w.privHex = extract("privateKey");
    w.pubHex = extract("publicKey");
    w.address = extract("address");
    w.loaded = !w.privHex.empty();
    return w.loaded;
}