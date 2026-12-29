#include <iostream>
#include <fstream>
#include <vector>
#include <string>
#include <map>
#include <mutex>
#include <thread>
#include <atomic>
#include <chrono>
#include <sstream>
#include <algorithm>
#include <cstring>
#include <cmath>
#include <ctime>

#include <winsock2.h>
#include <ws2tcpip.h>

#include <openssl/sha.h>
#include <openssl/evp.h>
#include <openssl/pem.h>
#include <openssl/ec.h>
#include <openssl/obj_mac.h>
#include <openssl/bn.h>
#include <openssl/rand.h>

#include "httplib.h"
#include "json.hpp"
#include "rng.h"

using json = nlohmann::json;
using namespace std;

static const int64_t MAX_SUPPLY = 60000000000LL;
static const int64_t BLOCK_REWARD = 1000000000LL;
static const uint32_t REWARD_END_BLOCK = 60;
static const uint32_t BLOCK_TIME = 60;
static const uint32_t DIFF_INTERVAL = 10;
static const uint32_t INITIAL_BITS = 0x207fffff;
static const uint32_t RPC_PORT = 8332;
static const uint32_t STRATUM_PORT = 3333;

struct TxIn { string prevTxId; uint32_t vout = 0; string scriptSig; };
struct TxOut { int64_t value = 0; string scriptPubKey; };
struct Transaction { string txid; vector<TxIn> vin; vector<TxOut> vout; string raw; };

struct Block {
    BlockHeader header;
    vector<Transaction> txs;
    string hash;
    uint32_t height = 0;
};

struct Wallet {
    string address;
    string privKeyPem;
    string pubKeyPem;
};

static mutex g_mutex;
static vector<Block> g_chain;
static map<string, Wallet> g_wallets;
static map<string, int64_t> g_balances;
static map<string, int64_t> g_utxo;
static string g_lastBlockHash;
static uint32_t g_height = 0;
static int64_t g_totalSupply = 0;

static string toHex(const uint8_t* data, size_t len) {
    static const char* hex = "0123456789abcdef";
    string s;
    s.reserve(len * 2);
    for (size_t i = 0; i < len; ++i) {
        s.push_back(hex[data[i] >> 4]);
        s.push_back(hex[data[i] & 15]);
    }
    return s;
}

static vector<uint8_t> fromHex(const string& s) {
    vector<uint8_t> out;
    if (s.size() % 2 != 0) return out;
    out.reserve(s.size() / 2);
    auto v = [](char c) -> int {
        if (c >= '0' && c <= '9') return c - '0';
        if (c >= 'a' && c <= 'f') return c - 'a' + 10;
        if (c >= 'A' && c <= 'F') return c - 'A' + 10;
        return -1;
    };
    for (size_t i = 0; i < s.size(); i += 2) {
        int hi = v(s[i]), lo = v(s[i + 1]);
        if (hi < 0 || lo < 0) return {};
        out.push_back((uint8_t)((hi << 4) | lo));
    }
    return out;
}

static string sha256Hex(const string& data) {
    uint8_t h[32];
    SHA256((const uint8_t*)data.data(), data.size(), h);
    return toHex(h, 32);
}

static string makeAddressFromPubKey(const string& pubPem) {
    uint8_t h[32];
    SHA256((const uint8_t*)pubPem.data(), pubPem.size(), h);
    string hex = toHex(h, 32);
    return "R" + hex.substr(0, 40);
}

static bool generateWallet(Wallet& w) {
    EVP_PKEY_CTX* ctx = EVP_PKEY_CTX_new_id(EVP_PKEY_EC, nullptr);
    if (!ctx) return false;
    if (EVP_PKEY_keygen_init(ctx) <= 0) { EVP_PKEY_CTX_free(ctx); return false; }
    if (EVP_PKEY_CTX_set_ec_paramgen_curve_nid(ctx, NID_secp256k1) <= 0) {
        EVP_PKEY_CTX_free(ctx); return false;
    }
    EVP_PKEY* pkey = nullptr;
    if (EVP_PKEY_keygen(ctx, &pkey) <= 0) { EVP_PKEY_CTX_free(ctx); return false; }
    EVP_PKEY_CTX_free(ctx);

    BIO* privBio = BIO_new(BIO_s_mem());
    PEM_write_bio_PrivateKey(privBio, pkey, nullptr, nullptr, 0, nullptr, nullptr);
    char* privData = nullptr;
    long privLen = BIO_get_mem_data(privBio, &privData);
    w.privKeyPem.assign(privData, privLen);
    BIO_free(privBio);

    BIO* pubBio = BIO_new(BIO_s_mem());
    PEM_write_bio_PUBKEY(pubBio, pkey);
    char* pubData = nullptr;
    long pubLen = BIO_get_mem_data(pubBio, &pubData);
    w.pubKeyPem.assign(pubData, pubLen);
    BIO_free(pubBio);

    EVP_PKEY_free(pkey);
    w.address = makeAddressFromPubKey(w.pubKeyPem);
    return true;
}

static uint32_t bitsToTarget(const uint32_t bits) {
    uint32_t exp = bits >> 24;
    uint32_t mant = bits & 0x00ffffff;
    if (exp <= 3) return mant >> (8 * (3 - exp));
    return mant;
}

static bool hashMeetsBits(const string& hashHex, uint32_t bits) {
    auto h = fromHex(hashHex);
    if (h.size() != 32) return false;
    uint32_t target = bitsToTarget(bits);
    uint32_t lead = 0;
    for (int i = 31; i >= 28; --i) lead = (lead << 8) | h[i];
    return lead <= target;
}

static string merkleRoot(const vector<Transaction>& txs) {
    if (txs.empty()) return string(64, '0');
    vector<string> level;
    for (const auto& t : txs) level.push_back(t.txid);
    while (level.size() > 1) {
        vector<string> next;
        for (size_t i = 0; i < level.size(); i += 2) {
            string a = level[i];
            string b = (i + 1 < level.size()) ? level[i + 1] : level[i];
            next.push_back(sha256Hex(a + b));
        }
        level.swap(next);
    }
    return level[0];
}

static void saveChain() {
    json j;
    j["height"] = g_height;
    j["lastBlockHash"] = g_lastBlockHash;
    j["totalSupply"] = g_totalSupply;

    json wallets = json::object();
    for (const auto& kv : g_wallets) {
        wallets[kv.first] = { {"priv", kv.second.privKeyPem}, {"pub", kv.second.pubKeyPem} };
    }
    j["wallets"] = wallets;

    json balances = json::object();
    for (const auto& kv : g_balances) balances[kv.first] = kv.second;
    j["balances"] = balances;

    json utxo = json::object();
    for (const auto& kv : g_utxo) utxo[kv.first] = kv.second;
    j["utxo"] = utxo;

    json blocks = json::array();
    for (const auto& b : g_chain) {
        json jb;
        json hdr;
        hdr["nVersion"] = b.header.nVersion;
        hdr["hashPrevBlock"] = toHex(b.header.hashPrevBlock, 32);
        hdr["hashMerkleRoot"] = toHex(b.header.hashMerkleRoot, 32);
        hdr["nTime"] = b.header.nTime;
        hdr["nBits"] = b.header.nBits;
        hdr["nNonce"] = b.header.nNonce;
        jb["header"] = hdr;
        jb["hash"] = b.hash;
        jb["height"] = b.height;
        json txs = json::array();
        for (const auto& t : b.txs) {
            json jt;
            jt["txid"] = t.txid;
            jt["raw"] = t.raw;
            json vin = json::array();
            for (const auto& in : t.vin) vin.push_back({ {"prevTxId", in.prevTxId}, {"vout", in.vout}, {"scriptSig", in.scriptSig} });
            json vout = json::array();
            for (const auto& out : t.vout) vout.push_back({ {"value", out.value}, {"scriptPubKey", out.scriptPubKey} });
            jt["vin"] = vin;
            jt["vout"] = vout;
            txs.push_back(jt);
        }
        jb["txs"] = txs;
        blocks.push_back(jb);
    }
    j["blocks"] = blocks;

    ofstream f("blockchain.json");
    f << j.dump(2);
}

static void loadChain() {
    ifstream f("blockchain.json");
    if (!f.good()) return;
    json j;
    f >> j;
    try {
        g_height = j.value("height", 0);
        g_lastBlockHash = j.value("lastBlockHash", "");
        g_totalSupply = j.value("totalSupply", 0LL);
        if (j.contains("wallets")) {
            for (auto& el : j["wallets"].items()) {
                Wallet w;
                w.address = el.key();
                w.privKeyPem = el.value().value("priv", "");
                w.pubKeyPem = el.value().value("pub", "");
                g_wallets[w.address] = w;
            }
        }
        if (j.contains("balances")) {
            for (auto& el : j["balances"].items()) g_balances[el.key()] = el.value().get<int64_t>();
        }
        if (j.contains("utxo")) {
            for (auto& el : j["utxo"].items()) g_utxo[el.key()] = el.value().get<int64_t>();
        }
        if (j.contains("blocks")) {
            for (auto& jb : j["blocks"]) {
                Block b;
                auto hdr = jb["header"];
                b.header.nVersion = hdr.value("nVersion", 1);
                auto prev = fromHex(hdr.value("hashPrevBlock", string(64, '0')));
                auto mer = fromHex(hdr.value("hashMerkleRoot", string(64, '0')));
                if (prev.size() == 32) memcpy(b.header.hashPrevBlock, prev.data(), 32);
                if (mer.size() == 32) memcpy(b.header.hashMerkleRoot, mer.data(), 32);
                b.header.nTime = hdr.value("nTime", 0u);
                b.header.nBits = hdr.value("nBits", INITIAL_BITS);
                b.header.nNonce = hdr.value("nNonce", 0u);
                b.hash = jb.value("hash", "");
                b.height = jb.value("height", 0u);
                for (auto& jt : jb["txs"]) {
                    Transaction t;
                    t.txid = jt.value("txid", "");
                    t.raw = jt.value("raw", "");
                    for (auto& ji : jt["vin"]) {
                        TxIn in;
                        in.prevTxId = ji.value("prevTxId", "");
                        in.vout = ji.value("vout", 0u);
                        in.scriptSig = ji.value("scriptSig", "");
                        t.vin.push_back(in);
                    }
                    for (auto& jo : jt["vout"]) {
                        TxOut out;
                        out.value = jo.value("value", 0LL);
                        out.scriptPubKey = jo.value("scriptPubKey", "");
                        t.vout.push_back(out);
                    }
                    b.txs.push_back(t);
                }
                g_chain.push_back(b);
            }
        }
    } catch (...) {}
}

static uint32_t computeNextBits() {
    if (g_chain.empty()) return INITIAL_BITS;
    if ((g_chain.size() % DIFF_INTERVAL) != 0) return g_chain.back().header.nBits;
    uint32_t oldBits = g_chain.back().header.nBits;
    uint32_t t0 = g_chain[g_chain.size() - DIFF_INTERVAL].header.nTime;
    uint32_t t1 = g_chain.back().header.nTime;
    uint64_t actual = (t1 > t0) ? (t1 - t0) : 1;
    uint64_t expected = (uint64_t)BLOCK_TIME * DIFF_INTERVAL;
    uint32_t target = bitsToTarget(oldBits);
    if (actual < expected) target = target / 2;
    else if (actual > expected * 2) target = target * 2;
    if (target < 1) target = 1;
    uint32_t exp = 3;
    uint32_t mant = target;
    while (mant > 0x00ffffff) { mant >>= 8; exp++; }
    return (exp << 24) | (mant & 0x00ffffff);
}

static bool validateBlock(const Block& b) {
    if (b.txs.empty()) return false;
    string mer = merkleRoot(b.txs);
    string hdrMer = toHex(b.header.hashMerkleRoot, 32);
    if (mer != hdrMer) return false;
    uint8_t out[32];
    RngHashHeader(&b.header, out);
    string h = toHex(out, 32);
    if (h != b.hash) return false;
    if (!hashMeetsBits(h, b.header.nBits)) return false;
    if (!g_chain.empty()) {
        string prev = toHex(b.header.hashPrevBlock, 32);
        if (prev != g_lastBlockHash) return false;
    }
    int64_t reward = (b.height >= 1 && b.height <= REWARD_END_BLOCK) ? BLOCK_REWARD : 0;
    int64_t coinbase = b.txs[0].vout.empty() ? 0 : b.txs[0].vout[0].value;
    if (coinbase > reward) return false;
    if (g_totalSupply + coinbase > MAX_SUPPLY) return false;
    return true;
}

static void applyBlock(const Block& b) {
    for (size_t ti = 0; ti < b.txs.size(); ++ti) {
        const auto& t = b.txs[ti];
        if (ti == 0) {
            for (size_t oi = 0; oi < t.vout.size(); ++oi) {
                const auto& out = t.vout[oi];
                g_balances[out.scriptPubKey] += out.value;
                g_totalSupply += out.value;
                g_utxo[t.txid + ":" + to_string(oi)] = out.value;
            }
        } else {
            for (const auto& in : t.vin) {
                string key = in.prevTxId + ":" + to_string(in.vout);
                auto it = g_utxo.find(key);
                if (it != g_utxo.end()) {
                    g_balances[in.scriptSig] -= it->second;
                    g_utxo.erase(it);
                }
            }
            for (size_t oi = 0; oi < t.vout.size(); ++oi) {
                const auto& out = t.vout[oi];
                g_balances[out.scriptPubKey] += out.value;
                g_utxo[t.txid + ":" + to_string(oi)] = out.value;
            }
        }
    }
    g_chain.push_back(b);
    g_height = b.height;
    g_lastBlockHash = b.hash;
}

static Block buildBlockTemplate(const string& minerAddress, const string& coinbaseMsg) {
    Block b;
    b.height = g_height + 1;
    b.header.nVersion = 1;
    if (!g_chain.empty()) {
        auto prev = fromHex(g_lastBlockHash);
        if (prev.size() == 32) memcpy(b.header.hashPrevBlock, prev.data(), 32);
    } else {
        memset(b.header.hashPrevBlock, 0, 32);
    }
    b.header.nTime = (uint32_t)time(nullptr);
    b.header.nBits = computeNextBits();
    b.header.nNonce = 0;

    Transaction cb;
    cb.txid = sha256Hex(coinbaseMsg + to_string(b.height) + to_string(b.header.nTime));
    cb.vin.push_back({string(64, '0'), 0xffffffff, coinbaseMsg});
    int64_t reward = (b.height >= 1 && b.height <= REWARD_END_BLOCK) ? BLOCK_REWARD : 0;
    cb.vout.push_back({reward, minerAddress});
    cb.raw = cb.txid;
    b.txs.push_back(cb);

    string mer = merkleRoot(b.txs);
    auto merBytes = fromHex(mer);
    if (merBytes.size() == 32) memcpy(b.header.hashMerkleRoot, merBytes.data(), 32);

    uint8_t h[32];
    RngHashHeader(&b.header, h);
    b.hash = toHex(h, 32);
    return b;
}

static json rpcGetBlockTemplate(const json& params) {
    string addr = "R0000000000000000000000000000000000000000";
    if (!params.empty() && params[0].is_object() && params[0].contains("coinbaseaddress")) {
        addr = params[0]["coinbaseaddress"].get<string>();
    }
    Block b = buildBlockTemplate(addr, "rngcoin");
    json j;
    j["version"] = b.header.nVersion;
    j["previousblockhash"] = toHex(b.header.hashPrevBlock, 32);
    j["height"] = b.height;
    j["time"] = b.header.nTime;
    j["bits"] = toHex((const uint8_t*)&b.header.nBits, 4);
    j["curtime"] = (uint32_t)time(nullptr);
    j["mintime"] = b.header.nTime;
    j["coinbasetxn"] = { {"data", b.txs[0].raw}, {"value", b.txs[0].vout[0].value} };
    j["transactions"] = json::array();
    j["target"] = string(64, 'f');
    return j;
}

static bool rpcSubmitBlock(const string& blockHex) {
    auto raw = fromHex(blockHex);
    if (raw.size() < 80) return false;
    Block b;
    memcpy(&b.header, raw.data(), 80);
    uint8_t h[32];
    RngHashHeader(&b.header, h);
    b.hash = toHex(h, 32);
    b.height = g_height + 1;
    Transaction cb;
    cb.txid = sha256Hex(blockHex);
    cb.vin.push_back({string(64, '0'), 0xffffffff, "pool"});
    cb.vout.push_back({(b.height <= REWARD_END_BLOCK) ? BLOCK_REWARD : 0, "R0000000000000000000000000000000000000000"});
    cb.raw = blockHex;
    b.txs.push_back(cb);
    auto mer = fromHex(merkleRoot(b.txs));
    if (mer.size() == 32) memcpy(b.header.hashMerkleRoot, mer.data(), 32);
    RngHashHeader(&b.header, h);
    b.hash = toHex(h, 32);
    if (!validateBlock(b)) return false;
    applyBlock(b);
    saveChain();
    return true;
}

static json handleRpc(const string& method, const json& params) {
    if (method == "getblocktemplate") return rpcGetBlockTemplate(params);
    if (method == "submitblock") {
        string hex = params.empty() ? "" : params[0].get<string>();
        return rpcSubmitBlock(hex) ? json(nullptr) : json("rejected");
    }
    if (method == "getblockchaininfo") {
        json j;
        j["chain"] = "rngcoin";
        j["blocks"] = g_height;
        j["bestblockhash"] = g_lastBlockHash;
        j["difficulty"] = 1.0;
        j["supply"] = g_totalSupply;
        return j;
    }
    if (method == "getblockcount") return g_height;
    if (method == "getblockhash") {
        uint32_t h = params.empty() ? 0 : params[0].get<uint32_t>();
        if (h < g_chain.size()) return g_chain[h].hash;
        return "";
    }
    if (method == "getblock") {
        string h = params.empty() ? "" : params[0].get<string>();
        for (const auto& b : g_chain) {
            if (b.hash == h) {
                json j;
                j["hash"] = b.hash;
                j["height"] = b.height;
                j["time"] = b.header.nTime;
                j["nonce"] = b.header.nNonce;
                j["bits"] = b.header.nBits;
                return j;
            }
        }
        return nullptr;
    }
    if (method == "validateaddress") {
        string a = params.empty() ? "" : params[0].get<string>();
        bool ok = g_wallets.count(a) > 0 || (!a.empty() && a[0] == 'R');
        return { {"isvalid", ok}, {"address", a} };
    }
    if (method == "getnewaddress") {
        Wallet w;
        if (!generateWallet(w)) return "";
        g_wallets[w.address] = w;
        g_balances[w.address] = 0;
        saveChain();
        return w.address;
    }
    if (method == "getbalance") {
        string a = params.empty() ? "" : params[0].get<string>();
        if (a.empty()) {
            int64_t total = 0;
            for (auto& kv : g_balances) total += kv.second;
            return total;
        }
        return g_balances[a];
    }
    if (method == "sendtoaddress") {
        string from = params[0].get<string>();
        string to = params[1].get<string>();
        int64_t amount = params[2].get<int64_t>();
        if (!g_wallets.count(from)) return "no wallet";
        if (g_balances[from] < amount) return "insufficient";
        g_balances[from] -= amount;
        g_balances[to] += amount;
        saveChain();
        return sha256Hex(from + to + to_string(amount) + to_string(time(nullptr)));
    }
    return nullptr;
}

struct StratumClient {
    SOCKET fd;
    string user;
    double diff;
};

static vector<StratumClient*> g_stratumClients;

static void stratumSend(SOCKET fd, const json& j) {
    string s = j.dump() + "\n";
    send(fd, s.data(), (int)s.size(), 0);
}

static void stratumBroadcast(const json& j) {
    lock_guard<mutex> lk(g_mutex);
    for (auto* c : g_stratumClients) stratumSend(c->fd, j);
}

static void stratumNotifyAll() {
    Block b = buildBlockTemplate("R0000000000000000000000000000000000000000", "stratum");
    json notify;
    notify["id"] = nullptr;
    notify["method"] = "mining.notify";
    notify["params"] = json::array({
        "job1",
        toHex(b.header.hashPrevBlock, 32),
        b.txs[0].raw,
        b.txs[0].raw,
        json::array(),
        toHex((const uint8_t*)&b.header.nVersion, 4),
        toHex((const uint8_t*)&b.header.nBits, 4),
        toHex((const uint8_t*)&b.header.nTime, 4),
        true
    });
    stratumBroadcast(notify);
}

static void stratumHandle(SOCKET fd, const string& line) {
    json req;
    try { req = json::parse(line); } catch (...) { return; }
    string method = req.value("method", "");
    json params = req.value("params", json::array());
    json resp;
    resp["id"] = req.value("id", json(nullptr));

    if (method == "mining.subscribe") {
        resp["result"] = json::array({json::array({json::array({"mining.notify", "s1"})}), "extranonce1", 4});
        resp["error"] = nullptr;
        stratumSend(fd, resp);
        return;
    }
    if (method == "mining.authorize") {
        resp["result"] = true;
        resp["error"] = nullptr;
        stratumSend(fd, resp);
        return;
    }
    if (method == "mining.submit") {
        string user = params.size() > 0 ? params[0].get<string>() : "";
        string nonceHex = params.size() > 4 ? params[4].get<string>() : "00000000";
        uint32_t nonce = (uint32_t)strtoul(nonceHex.c_str(), nullptr, 16);

        lock_guard<mutex> lk(g_mutex);
        Block b = buildBlockTemplate(user, "stratum");
        b.header.nNonce = nonce;
        uint8_t h[32];
        RngHashHeader(&b.header, h);
        b.hash = toHex(h, 32);
        bool ok = validateBlock(b);
        if (ok) {
            applyBlock(b);
            saveChain();
            resp["result"] = true;
            resp["error"] = nullptr;
            stratumSend(fd, resp);
            stratumNotifyAll();
        } else {
            resp["result"] = false;
            resp["error"] = json::array({21, "low difficulty share", nullptr});
            stratumSend(fd, resp);
        }
        return;
    }
}

static void stratumClientThread(SOCKET fd) {
    StratumClient* c = new StratumClient();
    c->fd = fd;
    c->diff = 1.0;
    {
        lock_guard<mutex> lk(g_mutex);
        g_stratumClients.push_back(c);
    }
    string buf;
    char tmp[4096];
    while (true) {
        int n = recv(fd, tmp, sizeof(tmp), 0);
        if (n <= 0) break;
        buf.append(tmp, n);
        size_t pos;
        while ((pos = buf.find('\n')) != string::npos) {
            string line = buf.substr(0, pos);
            buf.erase(0, pos + 1);
            if (!line.empty()) stratumHandle(fd, line);
        }
    }
    {
        lock_guard<mutex> lk(g_mutex);
        g_stratumClients.erase(remove(g_stratumClients.begin(), g_stratumClients.end(), c), g_stratumClients.end());
    }
    closesocket(fd);
    delete c;
}

static void stratumServerThread() {
    SOCKET srv = socket(AF_INET, SOCK_STREAM, 0);
    int opt = 1;
    setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, (const char*)&opt, sizeof(opt));
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = INADDR_ANY;
    addr.sin_port = htons(STRATUM_PORT);
    bind(srv, (sockaddr*)&addr, sizeof(addr));
    listen(srv, 64);
    while (true) {
        SOCKET fd = accept(srv, nullptr, nullptr);
        if (fd != INVALID_SOCKET) thread(stratumClientThread, fd).detach();
    }
}

int main() {
    WSADATA wsa;
    WSAStartup(MAKEWORD(2, 2), &wsa);
    loadChain();
    thread(stratumServerThread).detach();

    httplib::Server svr;
    svr.Post("/", [](const httplib::Request& req, httplib::Response& res) {
        json resp;
        try {
            json j = json::parse(req.body);
            string method = j.value("method", "");
            json params = j.value("params", json::array());
            json id = j.value("id", json(nullptr));
            lock_guard<mutex> lk(g_mutex);
            json result = handleRpc(method, params);
            resp["jsonrpc"] = "2.0";
            resp["result"] = result;
            resp["error"] = nullptr;
            resp["id"] = id;
        } catch (...) {
            resp["jsonrpc"] = "2.0";
            resp["result"] = nullptr;
            resp["error"] = "parse error";
            resp["id"] = nullptr;
        }
        res.set_content(resp.dump(), "application/json");
    });
    cout << "RNGCoin node RPC :" << RPC_PORT << " Stratum :" << STRATUM_PORT << endl;
    svr.listen("0.0.0.0", RPC_PORT);
    return 0;
}