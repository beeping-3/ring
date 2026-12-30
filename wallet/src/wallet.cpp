#include "wallet.h"
#include "crypto.h"
#include "http.h"
#include <sstream>
#include <iomanip>
#include <cstdlib>
#include <cctype>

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

static std::string extractJsonRaw(const std::string& body, const std::string& key) {
    std::string pat = "\"" + key + "\"";
    size_t pos = body.find(pat);
    if (pos == std::string::npos) return "";
    pos = body.find(':', pos + pat.size());
    if (pos == std::string::npos) return "";
    pos++;
    while (pos < body.size() && (body[pos] == ' ' || body[pos] == '\t')) pos++;
    if (pos < body.size() && body[pos] == '"') {
        size_t end = body.find('"', pos + 1);
        if (end == std::string::npos) return "";
        return body.substr(pos + 1, end - pos - 1);
    }
    size_t end = pos;
    while (end < body.size() &&
           (std::isdigit((unsigned char)body[end]) ||
            body[end] == '.' || body[end] == '-' || body[end] == '+' ||
            body[end] == 'e' || body[end] == 'E')) end++;
    return body.substr(pos, end - pos);
}

std::string unitsToCoin(long long units) {
    bool neg = units < 0;
    unsigned long long u = neg ? (unsigned long long)(-units) : (unsigned long long)units;
    unsigned long long whole = u / 100000000ULL;
    unsigned long long frac = u % 100000000ULL;
    std::ostringstream oss;
    if (neg) oss << "-";
    oss << whole << "." << std::setw(8) << std::setfill('0') << frac;
    return oss.str();
}

long long parseCoinsToUnits(const std::string& s) {
    std::string t;
    for (char c : s) {
        if (c == ' ' || c == '\t' || c == '\r' || c == '\n') continue;
        t.push_back(c);
    }
    if (t.empty()) return -1;
    bool neg = false;
    size_t i = 0;
    if (t[0] == '-') { neg = true; i = 1; }
    std::string whole, frac;
    bool dot = false;
    for (; i < t.size(); ++i) {
        char c = t[i];
        if (c == '.') { if (dot) return -1; dot = true; continue; }
        if (!std::isdigit((unsigned char)c)) return -1;
        if (!dot) whole.push_back(c);
        else frac.push_back(c);
    }
    if (whole.empty() && frac.empty()) return -1;
    if (frac.size() > 8) return -1;
    while (frac.size() < 8) frac.push_back('0');
    unsigned long long w = whole.empty() ? 0ULL : std::stoull(whole);
    unsigned long long f = frac.empty() ? 0ULL : std::stoull(frac);
    unsigned long long total = w * 100000000ULL + f;
    if (total > 9223372036854775807ULL) return -1;
    return neg ? -(long long)total : (long long)total;
}

void walletCreate(WalletState& w) {
    auto kp = generateKeyPair();
    w.pubkey = kp.pubkeyHex;
    w.privkey = kp.privkeyHex;
    w.addr = addressFromPubkey(w.pubkey);
    w.nonce = 0;
    w.balance_units = 0;
    w.staked_units = 0;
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
    w.balance_units = 0;
    w.staked_units = 0;
    return true;
}

void walletRefresh(WalletState& w, const std::string& baseUrl) {
    if (w.addr.empty()) return;
    auto r1 = httpGet(baseUrl + "/balance/" + w.addr);
    std::string b = extractJsonRaw(r1.body, "balance_units");
    std::string s = extractJsonRaw(r1.body, "staked_units");
    w.balance_units = b.empty() ? 0 : std::stoll(b);
    w.staked_units = s.empty() ? 0 : std::stoll(s);
    auto r2 = httpGet(baseUrl + "/nonce/" + w.addr);
    std::string n = extractJsonRaw(r2.body, "nonce");
    w.nonce = n.empty() ? 0 : std::stoi(n);
}

void walletGetStats(WalletState& w, const std::string& baseUrl) {
    auto r = httpGet(baseUrl + "/stats");
    w.network_pool = extractJsonString(r.body, "network_pool");
    w.total_supply = extractJsonString(r.body, "total_supply");
}

bool walletSend(WalletState& w, const std::string& baseUrl,
                const std::string& type,
                const std::string& to,
                long long amountUnits,
                const std::string& data,
                std::string& outMsg) {
    std::string target = (type == "transfer") ? to : w.addr;
    std::string amountStr = std::to_string(amountUnits);
    std::string pk = w.pubkey;
    for (char& c : pk) c = (char)std::tolower((unsigned char)c);

    std::string canonical =
        "{\"amount\":\"" + amountStr +
        "\",\"data\":\"" + data +
        "\",\"from\":\"" + w.addr +
        "\",\"nonce\":" + std::to_string(w.nonce) +
        ",\"pubkey\":\"" + pk +
        "\",\"to\":\"" + target +
        "\",\"type\":\"" + type + "\"}";

    std::string sig = signMessage(w.privkey, sha256Hex(canonical));

    std::string json =
        "{\"type\":\"" + type +
        "\",\"from\":\"" + w.addr +
        "\",\"to\":\"" + target +
        "\",\"amount\":\"" + amountStr +
        "\",\"data\":\"" + data +
        "\",\"nonce\":" + std::to_string(w.nonce) +
        ",\"pubkey\":\"" + pk +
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