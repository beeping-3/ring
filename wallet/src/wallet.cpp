#include "wallet.h"
#include "crypto.h"
#include "http.h"
#include <sstream>
#include <iomanip>
#include <cstdlib>
#include <cctype>
#include <cmath>

static std::string doubleToStr(double v) {
    std::ostringstream oss;
    oss << std::fixed << std::setprecision(8) << v;
    std::string s = oss.str();
    while (!s.empty() && s.back() == '0') s.pop_back();
    if (!s.empty() && s.back() == '.') s.pop_back();
    if (s.empty()) s = "0";
    return s;
}

static std::string extractJsonString(const std::string& body, const std::string& key) {
    std::string pat = "\"" + key + "\"";
    size_t pos = body.find(pat);
    if (pos == std::string::npos) return "";
    pos = body.find(':', pos + pat.size());
    if (pos == std::string::npos) return "";
    pos = body.find('"', pos + 1);
    if (pos == std::string::npos) return "";
    size_t end = body.find('"', pos + 1);
    if (end == std::string::npos) return "";
    return body.substr(pos + 1, end - pos - 1);
}

static double extractJsonNumber(const std::string& body, const std::string& key) {
    std::string pat = "\"" + key + "\"";
    size_t pos = body.find(pat);
    if (pos == std::string::npos) return 0;
    pos = body.find(':', pos + pat.size());
    if (pos == std::string::npos) return 0;
    pos++;
    while (pos < body.size() && (body[pos] == ' ' || body[pos] == '\t')) pos++;
    size_t end = pos;
    while (end < body.size() &&
           (std::isdigit((unsigned char)body[end]) ||
            body[end] == '.' || body[end] == '-' || body[end] == '+' ||
            body[end] == 'e' || body[end] == 'E')) end++;
    if (end == pos) return 0;
    return std::stod(body.substr(pos, end - pos));
}

void walletCreate(WalletState& w) {
    auto kp = generateKeyPair();
    w.pubkey = kp.pubkeyHex;
    w.privkey = kp.privkeyHex;
    w.addr = addressFromPubkey(w.pubkey);
    w.nonce = 0;
    w.balance = 0;
    w.staked = 0;
}

bool walletImport(WalletState& w, const std::string& privkeyHex) {
    if (privkeyHex.size() != crypto_sign_SECRETKEYBYTES * 2) return false;

    std::string sk;
    sk.reserve(crypto_sign_SECRETKEYBYTES);
    for (size_t i = 0; i < privkeyHex.size(); i += 2) {
        char c1 = privkeyHex[i];
        char c2 = privkeyHex[i + 1];
        if (!std::isxdigit((unsigned char)c1) || !std::isxdigit((unsigned char)c2)) return false;
        sk.push_back((char)std::stoi(privkeyHex.substr(i, 2), nullptr, 16));
    }

    unsigned char pk[crypto_sign_PUBLICKEYBYTES];
    if (crypto_sign_ed25519_sk_to_pk(pk, (const unsigned char*)sk.data()) != 0) return false;

    std::ostringstream oss;
    for (size_t i = 0; i < sizeof(pk); ++i)
        oss << std::hex << std::setw(2) << std::setfill('0') << (int)pk[i];

    w.privkey = privkeyHex;
    w.pubkey = oss.str();
    w.addr = addressFromPubkey(w.pubkey);
    w.nonce = 0;
    w.balance = 0;
    w.staked = 0;
    return true;
}

void walletRefresh(WalletState& w, const std::string& baseUrl) {
    if (w.addr.empty()) return;
    auto r1 = httpGet(baseUrl + "/balance/" + w.addr);
    w.balance = extractJsonNumber(r1.body, "balance");
    w.staked  = extractJsonNumber(r1.body, "staked");
    auto r2 = httpGet(baseUrl + "/nonce/" + w.addr);
    w.nonce = (int)extractJsonNumber(r2.body, "nonce");
}

bool walletSend(WalletState& w, const std::string& baseUrl,
                const std::string& type,
                const std::string& to,
                double amount,
                const std::string& data,
                std::string& outMsg) {
    std::string target = (type == "transfer") ? to : w.addr;

    std::string canonical =
        "{\"amount\":" + doubleToStr(amount) +
        ",\"data\":\"" + data +
        "\",\"from\":\"" + w.addr +
        "\",\"nonce\":" + std::to_string(w.nonce) +
        ",\"pubkey\":\"" + w.pubkey +
        "\",\"to\":\"" + target +
        "\",\"type\":\"" + type + "\"}";

    std::string sig = signMessage(w.privkey, sha256Hex(canonical));

    std::string json =
        "{\"type\":\"" + type +
        "\",\"from\":\"" + w.addr +
        "\",\"to\":\"" + target +
        "\",\"amount\":" + doubleToStr(amount) +
        ",\"data\":\"" + data +
        "\",\"nonce\":" + std::to_string(w.nonce) +
        ",\"pubkey\":\"" + w.pubkey +
        "\",\"signature\":\"" + sig + "\"}";

    auto resp = httpPostJson(baseUrl + "/tx", json);
    if (resp.status == 200) {
        outMsg = "TX accepted";
        return true;
    }
    auto err = extractJsonString(resp.body, "error");
    outMsg = "TX rejected: " + (err.empty() ? ("HTTP " + std::to_string(resp.status)) : err);
    return false;
}