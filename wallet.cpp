extern "C" {
    #include "monocypher-ed25519.h"
}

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
#include <chrono>

using namespace std;

#ifdef _MSC_VER
#define popen _popen
#define pclose _pclose
#endif

static const long long COIN = 100000000LL;
static const long long MIN_FEE = 10000LL;

struct Config {
    string host = "http://127.0.0.1:3001";
    string command;
    string arg1;
    string arg2;
    long long fee = -1;
};

Config parseArgs(int argc, char** argv) {
    Config c;
    vector<string> pos;
    for (int i = 1; i < argc; i++) {
        string a = argv[i];
        if (a == "--host" && i + 1 < argc) c.host = argv[++i];
        else if (a == "--fee" && i + 1 < argc) {
            string f = argv[++i];
            size_t p = f.find('.');
            if (p == string::npos) c.fee = stoll(f) * COIN;
            else {
                string whole = f.substr(0, p);
                string frac = f.substr(p + 1);
                while (frac.size() < 8) frac += '0';
                frac = frac.substr(0, 8);
                c.fee = stoll(whole) * COIN + stoll(frac);
            }
        }
        else pos.push_back(a);
    }
    if (pos.size() > 0) c.command = pos[0];
    if (pos.size() > 1) c.arg1 = pos[1];
    if (pos.size() > 2) c.arg2 = pos[2];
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
    string tmp = "ringcoin_w_" + to_string(rand()) + ".tmp";
    { ofstream o(tmp); o<<body; }
    string cmd = "curl -s -X POST -H \"Content-Type: application/json\" --data @" + tmp + " \"" + url + "\"";
    FILE* f = popen(cmd.c_str(), "r");
    string out; char buf[4096];
    if(f){ while(fgets(buf,sizeof(buf),f)) out+=buf; pclose(f); }
    remove(tmp.c_str());
    return out;
}

void hexToBytes(const string& hex, uint8_t* out, size_t n) {
    for (size_t i = 0; i < n; i++) {
        unsigned int b;
        stringstream hs;
        hs << std::hex << hex.substr(i * 2, 2);
        hs >> b;
        out[i] = (uint8_t)b;
    }
}
string bytesToHex(const uint8_t* data, size_t n) {
    stringstream ss;
    for (size_t i = 0; i < n; i++) ss << std::hex << setw(2) << setfill('0') << (int)data[i];
    return ss.str();
}

string make_seed(){
    uint8_t seed[32];
    string base = to_string(nowms()) + to_string(rand()) + to_string(rand()) + to_string(rand());
    string h = sha256str(base);
    hexToBytes(h, seed, 32);
    return bytesToHex(seed, 32);
}

void derive_pub(const string& seedHex, uint8_t pub[32]) {
    uint8_t seed[32];
    hexToBytes(seedHex, seed, 32);
    uint8_t sk[64];
    crypto_ed25519_key_pair(pub, sk, seed);
}

string make_address(const string& pubHex){
    string h = sha256str(pubHex + "ringcoin");
    return "RC" + h.substr(0, 38);
}
string load_secret(){
    ifstream f("ringcoin_wallet.txt");
    string s; getline(f, s);
    return s;
}
void save_secret(const string& s){
    ofstream f("ringcoin_wallet.txt");
    f << s;
}
long long get_balance(const string& host, const string& address){
    string b = run_get(host + "/balance?address=" + address);
    size_t p = b.find("\"balance\":");
    if (p == string::npos) return -1;
    size_t start = p + 10;
    size_t end = b.find_first_of(",}", start);
    return stoll(b.substr(start, end - start));
}
string format_coin(long long units){
    long long whole = units / COIN;
    long long frac = units % COIN;
    if (frac < 0) frac = -frac;
    stringstream ss;
    ss << whole << "." << setw(8) << setfill('0') << frac;
    return ss.str();
}
long long parse_coin(const string& s){
    size_t p = s.find('.');
    if (p == string::npos) return stoll(s) * COIN;
    string whole = s.substr(0, p);
    string frac = s.substr(p + 1);
    while (frac.size() < 8) frac += '0';
    frac = frac.substr(0, 8);
    return stoll(whole) * COIN + stoll(frac);
}

string make_tx(const string& seedHex, const string& from, const string& to, long long amount, long long fee, long long balance){
    string outputs = "[{\"amount\":" + to_string(balance - amount - fee) + ",\"address\":\"" + from + "\"},"
                    + "{\"amount\":" + to_string(amount) + ",\"address\":\"" + to + "\"}]";
    string payload = sha256str("{\"outputs\":" + outputs + ",\"fee\":" + to_string(fee) + "}");

    uint8_t seed[32];
    hexToBytes(seedHex, seed, 32);
    uint8_t pub[32];
    uint8_t sk[64];
    crypto_ed25519_key_pair(pub, sk, seed);

    uint8_t sig[64];
    crypto_ed25519_sign(sig, sk, (const uint8_t*)payload.data(), payload.size());

    string sigHex = bytesToHex(sig, 64);
    string pkHex = bytesToHex(pub, 32);

    stringstream ss;
    ss << "{\"id\":\"" << sha256str(to_string(nowms()) + to_string(rand())) << "\",";
    ss << "\"input\":{\"timestamp\":" << nowms() << ",\"amount\":" << balance
       << ",\"address\":\"" << from << "\",\"pubkey\":\"" << pkHex
       << "\",\"signature\":\"" << sigHex << "\"},";
    ss << "\"outputs\":" << outputs << ",";
    ss << "\"fee\":" << fee << "}";
    return ss.str();
}

int main(int argc, char** argv){
    srand(time(0));
    Config cfg = parseArgs(argc, argv);

    if (cfg.command == "new") {
        string seed = make_seed();
        save_secret(seed);
        uint8_t pub[32];
        derive_pub(seed, pub);
        string pubHex = bytesToHex(pub, 32);
        cout << "new wallet" << endl;
        cout << "seed: " << seed << endl;
        cout << "publicKey: " << pubHex << endl;
        cout << "address: " << make_address(pubHex) << endl;
        return 0;
    }
    if (cfg.command == "import") {
        if (cfg.arg1.empty()) { cout << "usage: wallet import <seed>" << endl; return 1; }
        save_secret(cfg.arg1);
        uint8_t pub[32];
        derive_pub(cfg.arg1, pub);
        string pubHex = bytesToHex(pub, 32);
        cout << "imported wallet" << endl;
        cout << "publicKey: " << pubHex << endl;
        cout << "address: " << make_address(pubHex) << endl;
        return 0;
    }
    if (cfg.command == "address") {
        string s = load_secret();
        if (s.empty()) { cout << "no wallet" << endl; return 1; }
        uint8_t pub[32];
        derive_pub(s, pub);
        cout << make_address(bytesToHex(pub, 32)) << endl;
        return 0;
    }
    if (cfg.command == "balance") {
        string addr = cfg.arg1;
        if (addr.empty()) {
            string s = load_secret();
            if (s.empty()) { cout << "no wallet" << endl; return 1; }
            uint8_t pub[32];
            derive_pub(s, pub);
            addr = make_address(bytesToHex(pub, 32));
        }
        long long b = get_balance(cfg.host, addr);
        cout << "address: " << addr << endl;
        cout << "balance: " << format_coin(b) << " RING" << endl;
        return 0;
    }
    if (cfg.command == "send") {
        string seed = load_secret();
        if (seed.empty()) { cout << "no wallet" << endl; return 1; }
        uint8_t pub[32];
        derive_pub(seed, pub);
        string from = make_address(bytesToHex(pub, 32));
        string to = cfg.arg1;
        long long amount = parse_coin(cfg.arg2);
        long long fee = cfg.fee >= 0 ? cfg.fee : MIN_FEE;
        long long bal = get_balance(cfg.host, from);
        if (bal < 0) { cout << "cannot get balance" << endl; return 1; }
        if (amount + fee > bal) { cout << "insufficient balance: " << format_coin(bal) << " RING" << endl; return 1; }
        string tx = make_tx(seed, from, to, amount, fee, bal);
        cout << run_post(cfg.host + "/transact", tx) << endl;
        return 0;
    }
    cout << "usage:\n"
         << "  wallet --host URL new\n"
         << "  wallet --host URL import <seed>\n"
         << "  wallet --host URL address\n"
         << "  wallet --host URL balance [addr]\n"
         << "  wallet --host URL send <to> <amount> [--fee N]\n";
    return 0;
}