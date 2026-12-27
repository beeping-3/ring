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

static const size_t MEMORY_SIZE = 1 << 20;
static const int MEMORY_ITERATIONS = 64;

struct Config {
    string address;
    string host = "http://127.0.0.1:3001";
    string stratumHost;
    int stratumPort = 0;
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
        else if (a == "--stratum" && i + 1 < argc) {
            string s = argv[++i];
            size_t p = s.find(':');
            if (p != string::npos) {
                c.stratumHost = s.substr(0, p);
                c.stratumPort = stoi(s.substr(p + 1));
            }
        }
    }
    if (c.threads < 1) c.threads = 1;
    return c;
}

struct SHA256 {
    uint32_t h[8]; uint64_t len; uint8_t buf[64]; size_t buflen;
    static const uint32_t K[64];
    static uint32_t rotr(uint32_t x, uint32_t n){return (x>>n)|(x<<(32-n));}
    SHA256(){ reset(); }
    void reset(){
        h[0]=0x6a09e667; h[1]=0xbb67ae85; h[2]=0x3c6ef372; h[3]=0xa54ff53a;
        h[4]=0x510e527f; h[5]=0x9b05688c; h[6]=0x1f83d9ab; h[7]=0x5be0cd19;
        len=0; buflen=0;
    }
    void update(const uint8_t* d, size_t n){
        len+=n;
        while(n){
            size_t take=min(n,(size_t)64-buflen);
            memcpy(buf+buflen,d,take);
            buflen+=take; d+=take; n-=take;
            if(buflen==64){ transform(); buflen=0; }
        }
    }
    void update(const string& s){ update((const uint8_t*)s.data(), s.size()); }
    void transform(){
        uint32_t w[64];
        for(int i=0;i<16;i++)
            w[i]=(buf[i*4]<<24)|(buf[i*4+1]<<16)|(buf[i*4+2]<<8)|buf[i*4+3];
        for(int i=16;i<64;i++){
            uint32_t s0=rotr(w[i-15],7)^rotr(w[i-15],18)^(w[i-15]>>3);
            uint32_t s1=rotr(w[i-2],17)^rotr(w[i-2],19)^(w[i-2]>>10);
            w[i]=w[i-16]+s0+w[i-7]+s1;
        }
        uint32_t a=h[0],b=h[1],c=h[2],d=h[3],e=h[4],f=h[5],g=h[6],hh=h[7];
        for(int i=0;i<64;i++){
            uint32_t S1=rotr(e,6)^rotr(e,11)^rotr(e,25);
            uint32_t ch=(e&f)^((~e)&g);
            uint32_t t1=hh+S1+ch+K[i]+w[i];
            uint32_t S0=rotr(a,2)^rotr(a,13)^rotr(a,22);
            uint32_t maj=(a&b)^(a&c)^(b&c);
            uint32_t t2=S0+maj;
            hh=g; g=f; f=e; e=d+t1; d=c; c=b; b=a; a=t1+t2;
        }
        h[0]+=a; h[1]+=b; h[2]+=c; h[3]+=d; h[4]+=e; h[5]+=f; h[6]+=g; h[7]+=hh;
    }
    string hex(){
        uint64_t bitlen=len*8;
        uint8_t pad=0x80; update(&pad,1);
        uint8_t z=0; while(buflen!=56) update(&z,1);
        uint8_t bl[8]; for(int i=0;i<8;i++) bl[i]=(bitlen>>(56-i*8))&0xff;
        update(bl,8);
        stringstream ss;
        for(int i=0;i<8;i++) ss<<std::hex<<setw(8)<<setfill('0')<<h[i];
        return ss.str();
    }
};
const uint32_t SHA256::K[64] = {
0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
};

string sha256str(const string& s){ SHA256 h; h.update(s); return h.hex(); }

string powHash(const string& header, long long nonce, vector<uint8_t>& mem) {
    string seedHex = sha256str(header + to_string(nonce));
    for (size_t i = 0; i < MEMORY_SIZE; i += 32) {
        stringstream ss;
        ss << seedHex << (char)(i & 0xff) << (char)((i >> 8) & 0xff)
           << (char)((i >> 16) & 0xff) << (char)((i >> 24) & 0xff);
        string h = sha256str(ss.str());
        for (int j = 0; j < 32 && i + j < MEMORY_SIZE; j++) {
            unsigned int b;
            stringstream hs;
            hs << std::hex << h.substr(j * 2, 2);
            hs >> b;
            mem[i + j] = (uint8_t)b;
        }
    }
    uint8_t cur[32];
    for (int i = 0; i < 32; i++) {
        stringstream hs;
        hs << std::hex << seedHex.substr(i * 2, 2);
        unsigned int b;
        hs >> b;
        cur[i] = (uint8_t)b;
    }
    for (int k = 0; k < MEMORY_ITERATIONS; k++) {
        uint32_t idx = ((uint32_t)cur[0] << 24) | ((uint32_t)cur[1] << 16) |
                       ((uint32_t)cur[2] << 8) | (uint32_t)cur[3];
        idx = idx % (MEMORY_SIZE - 32);
        uint8_t next[32];
        SHA256 h;
        h.update(cur, 32);
        h.update(&mem[idx], 32);
        string hex = h.hex();
        for (int i = 0; i < 32; i++) {
            stringstream hs;
            hs << std::hex << hex.substr(i * 2, 2);
            unsigned int b;
            hs >> b;
            next[i] = (uint8_t)b;
        }
        memcpy(cur, next, 32);
    }
    stringstream ss;
    for (int i = 0; i < 32; i++) ss << std::hex << setw(2) << setfill('0') << (int)cur[i];
    return ss.str();
}

string blockHeader(long long t, const string& lh, const string& data, int diff) {
    stringstream ss;
    ss << t << lh << data << diff;
    return ss.str();
}

long long nowms(){
    return (long long)chrono::duration_cast<chrono::milliseconds>(
        chrono::system_clock::now().time_since_epoch()).count();
}

string run_get(const string& url){
    string cmd = "curl -s \"" + url + "\"";
    FILE* f = popen(cmd.c_str(), "r");
    string out; char buf[4096];
    if(f){ while(fgets(buf,sizeof(buf),f)) out+=buf; pclose(f); }
    return out;
}
string run_post(const string& url, const string& body){
    string tmp = "ringcoin_m_" + to_string(rand()) + ".tmp";
    { ofstream o(tmp); o<<body; }
    string cmd = "curl -s -X POST -H \"Content-Type: application/json\" --data @" + tmp + " \"" + url + "\"";
    FILE* f = popen(cmd.c_str(), "r");
    string out; char buf[4096];
    if(f){ while(fgets(buf,sizeof(buf),f)) out+=buf; pclose(f); }
    remove(tmp.c_str());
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
long long extract_json_number(const string& s, const string& key) {
    string pat = "\"" + key + "\":";
    size_t p = s.find(pat);
    if (p == string::npos) return -1;
    p += pat.size();
    size_t e = p;
    while (e < s.size() && (isdigit((unsigned char)s[e]) || s[e] == '-')) e++;
    if (e == p) return -1;
    return stoll(s.substr(p, e - p));
}
string extract_json_raw(const string& s, const string& key) {
    string pat = "\"" + key + "\":";
    size_t p = s.find(pat);
    if (p == string::npos) return "";
    p += pat.size();
    if (p >= s.size()) return "";
    char c = s[p];
    if (c == '"') {
        size_t e = s.find("\"", p + 1);
        if (e == string::npos) return "";
        return s.substr(p, e - p + 1);
    }
    if (c == '[' || c == '{') {
        int depth = 0;
        size_t e = p;
        bool instr = false;
        for (; e < s.size(); e++) {
            char ch = s[e];
            if (ch == '"' && (e == 0 || s[e-1] != '\\')) instr = !instr;
            if (!instr) {
                if (ch == '[' || ch == '{') depth++;
                else if (ch == ']' || ch == '}') { depth--; if (depth == 0) { e++; break; } }
            }
        }
        return s.substr(p, e - p);
    }
    size_t e = p;
    while (e < s.size() && s[e] != ',' && s[e] != '}' && s[e] != '\n') e++;
    return s.substr(p, e - p);
}

mutex print_mtx;
atomic<long long> total_hashes(0);
atomic<long long> total_blocks(0);
atomic<bool> new_job_flag(false);
string current_job_id;
string current_prev_hash;
string current_data_json;
int current_difficulty = 3;
long long current_timestamp = 0;
string current_miner;
mutex job_mtx;
chrono::steady_clock::time_point start_time;

string format_duration(long long sec) {
    long long h = sec / 3600;
    long long m = (sec % 3600) / 60;
    long long s = sec % 60;
    stringstream ss;
    ss << setw(2) << setfill('0') << h << ":"
       << setw(2) << setfill('0') << m << ":"
       << setw(2) << setfill('0') << s;
    return ss.str();
}

bool fetch_job(const string& host, const string& miner) {
    string r = run_get(host + "/get-work?miner=" + miner);
    if (r.find("\"jobId\"") == string::npos) return false;
    string id = extract_json_string(r, "jobId");
    string prev = extract_json_string(r, "prevHash");
    string data = extract_json_raw(r, "data");
    long long diff = extract_json_number(r, "difficulty");
    long long ts = extract_json_number(r, "timestamp");
    if (id.empty() || prev.empty() || data.empty() || diff <= 0) return false;
    lock_guard<mutex> lk(job_mtx);
    current_job_id = id;
    current_prev_hash = prev;
    current_data_json = data;
    current_difficulty = (int)diff;
    current_timestamp = ts;
    current_miner = miner;
    new_job_flag = true;
    return true;
}

void miner_worker(string host, string address, int id, long long nonce_start) {
    vector<uint8_t> mem(MEMORY_SIZE);
    long long nonce = nonce_start;
    while (true) {
        if (new_job_flag.exchange(false)) {
            nonce = nonce_start;
        }
        string jobId;
        string prevHash;
        string dataJson;
        int diff;
        long long ts;
        {
            lock_guard<mutex> lk(job_mtx);
            jobId = current_job_id;
            prevHash = current_prev_hash;
            dataJson = current_data_json;
            diff = current_difficulty;
            ts = current_timestamp;
        }
        if (jobId.empty()) {
            this_thread::sleep_for(chrono::milliseconds(100));
            continue;
        }
        nonce++;
        string header = blockHeader(ts, prevHash, dataJson, diff);
        string h = powHash(header, nonce, mem);
        total_hashes++;
        if (h.substr(0, diff) == string(diff, '0')) {
            stringstream body;
            body << "{\"jobId\":\"" << jobId << "\","
                 << "\"timestamp\":" << ts << ","
                 << "\"lastHash\":\"" << prevHash << "\","
                 << "\"hash\":\"" << h << "\","
                 << "\"data\":" << dataJson << ","
                 << "\"nonce\":" << nonce << ","
                 << "\"difficulty\":" << diff << "}";
            string r = run_post(host + "/submit-block", body.str());
            if (r.find("\"ok\":true") != string::npos) {
                total_blocks++;
                lock_guard<mutex> lk(print_mtx);
                cout << "[thread " << id << "] block accepted " << h.substr(0, 16)
                     << "... total blocks: " << total_blocks.load() << endl;
                fetch_job(host, address);
            } else {
                lock_guard<mutex> lk(print_mtx);
                cout << "[thread " << id << "] block rejected: " << r.substr(0, 120) << endl;
                fetch_job(host, address);
            }
        }
    }
}

void job_refresher(string host, string address) {
    while (true) {
        this_thread::sleep_for(chrono::milliseconds(2000));
        fetch_job(host, address);
    }
}

void print_status() {
    while (true) {
        this_thread::sleep_for(chrono::seconds(10));
        auto now_tp = chrono::steady_clock::now();
        long long uptime = chrono::duration_cast<chrono::seconds>(now_tp - start_time).count();
        long long hashes = total_hashes.load();
        long long blocks = total_blocks.load();
        double hashrate = uptime > 0 ? (double)hashes / (double)uptime : 0.0;
        lock_guard<mutex> lk(print_mtx);
        cout << "----------------------------------------" << endl;
        cout << " uptime: " << format_duration(uptime) << endl;
        cout << " hashrate: " << fixed << setprecision(2) << hashrate << " H/s" << endl;
        cout << " blocks: " << blocks << endl;
        cout << " hashes: " << hashes << endl;
        cout << "----------------------------------------" << endl;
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
        cout << "usage: miner --address <address> [--threads N] [--host URL] [--pool pool.json] [--stratum host:port]\n";
        return 1;
    }
    cout << "RingCoin miner" << endl;
    cout << "address: " << cfg.address << endl;
    cout << "host: " << cfg.host << endl;
    cout << "threads: " << cfg.threads << endl;
    cout << "memory: " << MEMORY_SIZE << " bytes, iterations: " << MEMORY_ITERATIONS << endl;
    cout << "----------------------------------------" << endl;

    start_time = chrono::steady_clock::now();

    if (!fetch_job(cfg.host, cfg.address)) {
        cout << "failed to fetch initial job" << endl;
        return 1;
    }

    thread refresher(job_refresher, cfg.host, cfg.address);
    thread status_thread(print_status);

    vector<thread> workers;
    for (int i = 0; i < cfg.threads; i++) {
        workers.emplace_back(miner_worker, cfg.host, cfg.address, i, (long long)i * 1000000000LL);
    }
    for (auto& t : workers) t.join();
    refresher.join();
    status_thread.join();
    return 0;
}