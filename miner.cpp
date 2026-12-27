#include <iostream>
#include <string>
#include <vector>
#include <sstream>
#include <fstream>
#include <ctime>
#include <cstdint>
#include <iomanip>
#include <algorithm>
#include <cstring>
#include <thread>
#include <mutex>
#include <atomic>
#include <chrono>

using namespace std;

#ifdef _MSC_VER
#define popen _popen
#define pclose _pclose
#endif

struct Config {
    string address;
    string host = "http://127.0.0.1:3001";
    int threads = 1;
    string poolFile;
};

Config parseArgs(int argc, char** argv) {
    Config c;
    for (int i = 1; i < argc; i++) {
        string a = argv[i];
        if (a == "--address" && i + 1 < argc) c.address = argv[++i];
        else if (a == "--host" && i + 1 < argc) c.host = argv[++i];
        else if (a == "--threads" && i + 1 < argc) c.threads = stoi(argv[++i]);
        else if (a == "--pool" && i + 1 < argc) c.poolFile = argv[++i];
    }
    if (c.threads < 1) c.threads = 1;
    return c;
}

string run_get(const string& url){
    string cmd = "curl -s \"" + url + "\"";
    FILE* f = popen(cmd.c_str(), "r");
    string out; char buf[4096];
    if(f){ while(fgets(buf,sizeof(buf),f)) out+=buf; pclose(f); }
    return out;
}

string extract_json_string(const string& s, const string& key) {
    string pat = "\"" + key + "\":\"";
    size_t p = s.find(pat);
    if (p == string::npos) return "";
    p += pat.size();
    size_t e = s.find("\"", p);
    if (e == string::npos) return "";
    return s.substr(p, e - p);
}

mutex print_mtx;
atomic<long long> total_mined(0);

void miner_worker(string host, string address, int id) {
    while (true) {
        string r = run_get(host + "/mine-transactions?miner=" + address);
        if (r.find("\"hash\"") != string::npos) {
            total_mined++;
            string hash = extract_json_string(r, "hash");
            lock_guard<mutex> lk(print_mtx);
            cout << "[thread " << id << "] mined block " << hash.substr(0, 16)
                 << "... total: " << total_mined.load() << endl;
        } else {
            this_thread::sleep_for(chrono::milliseconds(500));
        }
    }
}

int main(int argc, char** argv){
    Config cfg = parseArgs(argc, argv);
    if (!cfg.poolFile.empty()) {
        ifstream f(cfg.poolFile);
        if (f) {
            stringstream ss; ss << f.rdbuf();
            string content = ss.str();
            string addr = extract_json_string(content, "address");
            string host = extract_json_string(content, "host");
            if (!addr.empty()) cfg.address = addr;
            if (!host.empty()) cfg.host = host;
        }
    }
    if (cfg.address.empty()) {
        cout << "usage: miner --address <address> [--threads N] [--host URL] [--pool pool.json]\n";
        return 1;
    }
    cout << "RingCoin miner" << endl;
    cout << "address: " << cfg.address << endl;
    cout << "host: " << cfg.host << endl;
    cout << "threads: " << cfg.threads << endl;

    vector<thread> workers;
    for (int i = 0; i < cfg.threads; i++) {
        workers.emplace_back(miner_worker, cfg.host, cfg.address, i);
    }
    for (auto& t : workers) t.join();
    return 0;
}