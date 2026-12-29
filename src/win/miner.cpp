#include <iostream>
#include <string>
#include <thread>
#include <vector>
#include <atomic>
#include <mutex>
#include <chrono>
#include <cstring>
#include <cstdlib>

#include <winsock2.h>
#include <ws2tcpip.h>

#include "json.hpp"
#include "rng.h"

using json = nlohmann::json;
using namespace std;

static string g_host;
static int g_port = 3333;
static string g_user;
static int g_threads = 4;
static SOCKET g_sock = INVALID_SOCKET;
static mutex g_sendMutex;
static atomic<bool> g_running(true);
static atomic<uint64_t> g_hashes(0);
static atomic<uint64_t> g_blocks(0);

static string g_prevHash = string(64, '0');
static string g_merkle = string(64, '0');
static uint32_t g_version = 1;
static uint32_t g_bits = 0x207fffff;
static uint32_t g_time = 0;
static string g_jobId = "job1";
static mutex g_jobMutex;

static string toHex4(uint32_t v) {
    static const char* hex = "0123456789abcdef";
    string s(8, '0');
    for (int i = 7; i >= 0; --i) {
        s[i] = hex[v & 15];
        v >>= 4;
    }
    return s;
}

static int hexVal(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return 0;
}

static vector<uint8_t> hexToBytes(const string& h) {
    vector<uint8_t> out;
    out.reserve(h.size() / 2);
    for (size_t i = 0; i + 1 < h.size(); i += 2) {
        out.push_back((uint8_t)((hexVal(h[i]) << 4) | hexVal(h[i + 1])));
    }
    return out;
}

static void sendLine(const json& j) {
    lock_guard<mutex> lk(g_sendMutex);
    string s = j.dump() + "\n";
    send(g_sock, s.data(), (int)s.size(), 0);
}

static void minerThread(int tid) {
    while (g_running) {
        string prevHex, merHex, jobId;
        uint32_t ver, bits, tm;
        {
            lock_guard<mutex> lk(g_jobMutex);
            prevHex = g_prevHash;
            merHex = g_merkle;
            ver = g_version;
            bits = g_bits;
            tm = g_time;
            jobId = g_jobId;
        }
        auto prev = hexToBytes(prevHex);
        auto mer = hexToBytes(merHex);

        BlockHeader h;
        h.nVersion = (int32_t)ver;
        memset(h.hashPrevBlock, 0, 32);
        memset(h.hashMerkleRoot, 0, 32);
        if (prev.size() == 32) memcpy(h.hashPrevBlock, prev.data(), 32);
        if (mer.size() == 32) memcpy(h.hashMerkleRoot, mer.data(), 32);
        h.nTime = tm;
        h.nBits = bits;

        for (uint32_t nonce = (uint32_t)tid; g_running; nonce += (uint32_t)g_threads) {
            h.nNonce = nonce;
            uint8_t out[32];
            RngHashHeader(&h, out);
            g_hashes++;
            if (out[31] == 0 && out[30] == 0 && out[29] == 0) {
                string nonceHex = toHex4(nonce);
                json submit;
                submit["id"] = 4;
                submit["method"] = "mining.submit";
                submit["params"] = json::array({g_user, jobId, "", "", nonceHex});
                sendLine(submit);
                g_blocks++;
                cout << "[+] share found nonce=" << nonceHex << endl;
            }
        }
    }
}

static void recvThread() {
    string buf;
    char tmp[4096];
    while (g_running) {
        int n = recv(g_sock, tmp, sizeof(tmp), 0);
        if (n <= 0) break;
        buf.append(tmp, n);
        size_t pos;
        while ((pos = buf.find('\n')) != string::npos) {
            string line = buf.substr(0, pos);
            buf.erase(0, pos + 1);
            if (line.empty()) continue;
            json j;
            try { j = json::parse(line); } catch (...) { continue; }
            string method = j.value("method", "");
            if (method == "mining.notify") {
                auto p = j["params"];
                lock_guard<mutex> lk(g_jobMutex);
                g_jobId = p[0].get<string>();
                g_prevHash = p[1].get<string>();
                g_merkle = p[2].get<string>();
                g_version = (uint32_t)strtoul(p[5].get<string>().c_str(), nullptr, 16);
                g_bits = (uint32_t)strtoul(p[6].get<string>().c_str(), nullptr, 16);
                g_time = (uint32_t)strtoul(p[7].get<string>().c_str(), nullptr, 16);
            } else if (method == "mining.set_difficulty") {
                cout << "[*] difficulty set" << endl;
            }
        }
    }
}

int main(int argc, char** argv) {
    for (int i = 1; i < argc; ++i) {
        string a = argv[i];
        if (a == "--host" && i + 1 < argc) g_host = argv[++i];
        else if (a == "--port" && i + 1 < argc) g_port = atoi(argv[++i]);
        else if (a == "--user" && i + 1 < argc) g_user = argv[++i];
        else if (a == "--threads" && i + 1 < argc) g_threads = atoi(argv[++i]);
    }
    if (g_host.empty() || g_user.empty()) {
        cout << "Usage: miner.exe --host IP --port 3333 --user ADDRESS --threads 4" << endl;
        return 1;
    }
    WSADATA wsa;
    WSAStartup(MAKEWORD(2, 2), &wsa);

    g_sock = socket(AF_INET, SOCK_STREAM, 0);
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons((u_short)g_port);
    inet_pton(AF_INET, g_host.c_str(), &addr.sin_addr);
    if (connect(g_sock, (sockaddr*)&addr, sizeof(addr)) == SOCKET_ERROR) {
        cout << "connect failed" << endl;
        return 1;
    }

    json sub;
    sub["id"] = 1;
    sub["method"] = "mining.subscribe";
    sub["params"] = json::array({"rngminer/1.0"});
    sendLine(sub);

    json auth;
    auth["id"] = 2;
    auth["method"] = "mining.authorize";
    auth["params"] = json::array({g_user, "x"});
    sendLine(auth);

    thread(recvThread).detach();
    vector<thread> threads;
    for (int i = 0; i < g_threads; ++i) threads.emplace_back(minerThread, i);

    auto last = chrono::steady_clock::now();
    uint64_t lastH = 0;
    while (g_running) {
        this_thread::sleep_for(chrono::seconds(5));
        auto now = chrono::steady_clock::now();
        double dt = chrono::duration<double>(now - last).count();
        uint64_t h = g_hashes.load();
        cout << "[*] hashrate " << (uint64_t)((h - lastH) / dt) << " H/s total=" << h
             << " blocks=" << g_blocks.load() << endl;
        last = now;
        lastH = h;
    }
    return 0;
}