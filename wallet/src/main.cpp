#include <windows.h>
#include <sodium.h>
#include <string>
#include <thread>
#include "wallet.h"

static WalletState g_wallet;
static HWND hAddr, hBal, hNodeUrl, hImportKey, hTo, hAmount, hData, hLog;
static HWND hBtnCreate, hBtnImport, hBtnRefresh, hBtnSend, hBtnStake, hBtnUnstake, hBtnStats;

#define WM_APP_LOG     (WM_APP + 1)
#define WM_APP_BALANCE (WM_APP + 2)
#define WM_APP_DONE    (WM_APP + 3)
#define WM_APP_STATS   (WM_APP + 4)

static HWND makeLabel(HWND parent, LPCWSTR text, int x, int y, int w, int h) {
    return CreateWindowExW(0, L"STATIC", text, WS_CHILD | WS_VISIBLE,
        x, y, w, h, parent, nullptr, GetModuleHandle(nullptr), nullptr);
}

static HWND makeEdit(HWND parent, int x, int y, int w, int h, int maxLen = 0) {
    HWND hw = CreateWindowExW(WS_EX_CLIENTEDGE, L"EDIT", L"",
        WS_CHILD | WS_VISIBLE | WS_BORDER | ES_AUTOHSCROLL,
        x, y, w, h, parent, nullptr, GetModuleHandle(nullptr), nullptr);
    if (maxLen > 0) SendMessageW(hw, EM_SETLIMITTEXT, maxLen, 0);
    return hw;
}

static HWND makeButton(HWND parent, LPCWSTR text, int x, int y, int w, int h, int id) {
    return CreateWindowExW(0, L"BUTTON", text,
        WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON,
        x, y, w, h, parent, (HMENU)(INT_PTR)id,
        GetModuleHandle(nullptr), nullptr);
}

static std::string getText(HWND hw) {
    int len = GetWindowTextLengthW(hw);
    if (len == 0) return "";
    std::wstring ws(len + 1, L'\0');
    GetWindowTextW(hw, &ws[0], len + 1);
    ws.resize(len);
    int n = WideCharToMultiByte(CP_UTF8, 0, ws.c_str(), -1, nullptr, 0, nullptr, nullptr);
    std::string s(n, '\0');
    WideCharToMultiByte(CP_UTF8, 0, ws.c_str(), -1, &s[0], n, nullptr, nullptr);
    if (!s.empty() && s.back() == '\0') s.pop_back();
    return s;
}

static void setText(HWND hw, const std::string& s) {
    int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), -1, nullptr, 0);
    std::wstring ws(n, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.c_str(), -1, &ws[0], n);
    while (!ws.empty() && ws.back() == L'\0') ws.pop_back();
    SetWindowTextW(hw, ws.c_str());
}

static void appendLog(const std::string& line) {
    int len = GetWindowTextLengthW(hLog);
    std::wstring cur(len + 1, L'\0');
    GetWindowTextW(hLog, &cur[0], len + 1);
    cur.resize(len);

    int n = MultiByteToWideChar(CP_UTF8, 0, line.c_str(), -1, nullptr, 0);
    std::wstring wline(n, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, line.c_str(), -1, &wline[0], n);
    while (!wline.empty() && wline.back() == L'\0') wline.pop_back();

    if (!cur.empty()) cur += L"\r\n";
    cur += wline;
    SetWindowTextW(hLog, cur.c_str());
    SendMessageW(hLog, EM_SETSEL, cur.size(), cur.size());
    SendMessageW(hLog, EM_SCROLLCARET, 0, 0);
}

static void postLog(HWND hwnd, const std::string& s) {
    auto* p = new std::string(s);
    PostMessageW(hwnd, WM_APP_LOG, 0, (LPARAM)p);
}

static std::string nodeUrl() {
    std::string u = getText(hNodeUrl);
    if (u.empty()) u = "http://127.0.0.1:3001";
    return u;
}

static void doCreate(HWND hwnd) {
    walletCreate(g_wallet);
    setText(hAddr, g_wallet.addr);
    postLog(hwnd, "Wallet created.");
    postLog(hwnd, "Address: " + g_wallet.addr);
    postLog(hwnd, "Privkey: " + g_wallet.privkey);
}

static void refreshWorker(HWND hwnd, std::string url) {
    if (g_wallet.addr.empty()) { postLog(hwnd, "Create wallet first."); return; }
    walletRefresh(g_wallet, url);
    PostMessageW(hwnd, WM_APP_BALANCE, 0, 0);
    postLog(hwnd, "Balance refreshed.");
}

static void doRefresh(HWND hwnd) {
    std::string url = nodeUrl();
    std::thread([hwnd, url]() { refreshWorker(hwnd, url); }).detach();
}

static void statsWorker(HWND hwnd, std::string url) {
    walletGetStats(g_wallet, url);
    PostMessageW(hwnd, WM_APP_STATS, 0, 0);
}

static void doStats(HWND hwnd) {
    std::string url = nodeUrl();
    std::thread([hwnd, url]() { statsWorker(hwnd, url); }).detach();
}

static void sendWorker(HWND hwnd, std::string type, std::string to,
                       long long amountUnits, std::string data, std::string url) {
    if (g_wallet.addr.empty()) { postLog(hwnd, "Create wallet first."); return; }
    if (data.size() > 128) { postLog(hwnd, "Data too long (max 128)."); return; }
    std::string msg;
    bool ok = walletSend(g_wallet, url, type, to, amountUnits, data, msg);
    postLog(hwnd, msg);
    if (ok) {
        walletRefresh(g_wallet, url);
        PostMessageW(hwnd, WM_APP_BALANCE, 0, 0);
    }
    PostMessageW(hwnd, WM_APP_DONE, 0, 0);
}

static void doSend(HWND hwnd) {
    std::string to = getText(hTo);
    std::string amtStr = getText(hAmount);
    std::string data = getText(hData);
    if (to.empty() || amtStr.empty()) { postLog(hwnd, "Fill To and Amount."); return; }
    long long units = parseCoinsToUnits(amtStr);
    if (units <= 0) { postLog(hwnd, "Invalid amount (max 8 decimals)."); return; }
    std::string url = nodeUrl();
    std::thread([hwnd, to, units, data, url]() {
        sendWorker(hwnd, "transfer", to, units, data, url);
    }).detach();
}

static void doStake(HWND hwnd) {
    std::string amtStr = getText(hAmount);
    std::string data = getText(hData);
    if (amtStr.empty()) { postLog(hwnd, "Fill Amount."); return; }
    long long units = parseCoinsToUnits(amtStr);
    if (units <= 0) { postLog(hwnd, "Invalid amount."); return; }
    std::string url = nodeUrl();
    std::string addr = g_wallet.addr;
    std::thread([hwnd, addr, units, data, url]() {
        sendWorker(hwnd, "stake", addr, units, data, url);
    }).detach();
}

static void doUnstake(HWND hwnd) {
    std::string amtStr = getText(hAmount);
    std::string data = getText(hData);
    if (amtStr.empty()) { postLog(hwnd, "Fill Amount."); return; }
    long long units = parseCoinsToUnits(amtStr);
    if (units <= 0) { postLog(hwnd, "Invalid amount."); return; }
    std::string url = nodeUrl();
    std::string addr = g_wallet.addr;
    std::thread([hwnd, addr, units, data, url]() {
        sendWorker(hwnd, "unstake", addr, units, data, url);
    }).detach();
}

static void doImport(HWND hwnd) {
    std::string key = getText(hImportKey);
    while (!key.empty() && (key.back() == '\r' || key.back() == '\n' || key.back() == ' '))
        key.pop_back();
    while (!key.empty() && (key.front() == ' ' || key.front() == '\t'))
        key.erase(key.begin());

    if (key.empty()) { postLog(hwnd, "Paste private key into Import key field."); return; }

    if (walletImport(g_wallet, key)) {
        setText(hAddr, g_wallet.addr);
        postLog(hwnd, "Wallet imported.");
        postLog(hwnd, "Address: " + g_wallet.addr);
        std::string url = nodeUrl();
        std::thread([hwnd, url]() { refreshWorker(hwnd, url); }).detach();
    } else {
        postLog(hwnd, "Invalid private key.");
    }
}

static LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    switch (msg) {
        case WM_CREATE: {
            makeLabel(hwnd, L"Address:", 20, 20, 70, 20);
            hAddr = makeEdit(hwnd, 100, 16, 460, 24);

            makeLabel(hwnd, L"Node URL:", 20, 52, 70, 20);
            hNodeUrl = makeEdit(hwnd, 100, 48, 460, 24);
            setText(hNodeUrl, "http://127.0.0.1:3001");

            makeLabel(hwnd, L"Import key:", 20, 84, 70, 20);
            hImportKey = makeEdit(hwnd, 100, 80, 340, 24);
            hBtnImport = makeButton(hwnd, L"Import wallet", 450, 78, 110, 28, 6);

            hBal = makeLabel(hwnd, L"Balance: -", 20, 116, 540, 20);

            hBtnCreate  = makeButton(hwnd, L"Create wallet", 20, 144, 120, 32, 1);
            hBtnRefresh = makeButton(hwnd, L"Refresh balance", 150, 144, 130, 32, 2);
            hBtnStats   = makeButton(hwnd, L"Network stats", 290, 144, 130, 32, 7);

            makeLabel(hwnd, L"To:", 20, 192, 40, 20);
            hTo = makeEdit(hwnd, 70, 188, 490, 24);

            makeLabel(hwnd, L"Amount:", 20, 224, 60, 20);
            hAmount = makeEdit(hwnd, 90, 220, 140, 24);

            makeLabel(hwnd, L"Data (max 128):", 250, 224, 120, 20);
            hData = makeEdit(hwnd, 380, 220, 180, 24, 128);

            hBtnSend    = makeButton(hwnd, L"Send", 20, 256, 160, 32, 3);
            hBtnStake   = makeButton(hwnd, L"Stake", 190, 256, 160, 32, 4);
            hBtnUnstake = makeButton(hwnd, L"Unstake", 360, 256, 160, 32, 5);

            hLog = CreateWindowExW(WS_EX_CLIENTEDGE, L"EDIT", L"",
                WS_CHILD | WS_VISIBLE | WS_BORDER | ES_MULTILINE | ES_AUTOVSCROLL | ES_READONLY | WS_VSCROLL,
                20, 300, 540, 170, hwnd, nullptr, GetModuleHandle(nullptr), nullptr);
            return 0;
        }
        case WM_COMMAND: {
            int id = LOWORD(wp);
            if (id == 1) doCreate(hwnd);
            else if (id == 2) doRefresh(hwnd);
            else if (id == 3) doSend(hwnd);
            else if (id == 4) doStake(hwnd);
            else if (id == 5) doUnstake(hwnd);
            else if (id == 6) doImport(hwnd);
            else if (id == 7) doStats(hwnd);
            return 0;
        }
        case WM_APP_LOG: {
            auto* s = (std::string*)lp;
            appendLog(*s);
            delete s;
            return 0;
        }
        case WM_APP_BALANCE: {
            std::string s = "Balance: " + unitsToCoin(g_wallet.balance_units) +
                            " RNG  |  Staked: " + unitsToCoin(g_wallet.staked_units) +
                            " RNG  |  Nonce: " + std::to_string(g_wallet.nonce);
            setText(hBal, s);
            return 0;
        }
        case WM_APP_STATS: {
            std::string s = "Network pool: " + g_wallet.network_pool +
                            " RNG  |  Total supply: " + g_wallet.total_supply + " RNG";
            postLog(hwnd, s);
            return 0;
        }
        case WM_CTLCOLORSTATIC:
        case WM_CTLCOLOREDIT: {
            HDC hdc = (HDC)wp;
            SetTextColor(hdc, RGB(0, 0, 0));
            SetBkColor(hdc, RGB(255, 255, 255));
            return (LRESULT)GetStockObject(WHITE_BRUSH);
        }
        case WM_DESTROY:
            PostQuitMessage(0);
            return 0;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

int WINAPI WinMain(HINSTANCE hInst, HINSTANCE, LPSTR, int nCmdShow) {
    if (sodium_init() < 0) return 1;

    WNDCLASSW wc = {};
    wc.lpfnWndProc = WndProc;
    wc.hInstance = hInst;
    wc.hbrBackground = (HBRUSH)GetStockObject(WHITE_BRUSH);
    wc.lpszClassName = L"RingCoinWallet";
    wc.hCursor = LoadCursor(nullptr, IDC_ARROW);
    RegisterClassW(&wc);

    HWND hwnd = CreateWindowExW(0, L"RingCoinWallet", L"RingCoin Wallet",
        WS_OVERLAPPEDWINDOW & ~WS_MAXIMIZEBOX & ~WS_THICKFRAME,
        CW_USEDEFAULT, CW_USEDEFAULT, 600, 560,
        nullptr, nullptr, hInst, nullptr);
    ShowWindow(hwnd, nCmdShow);
    UpdateWindow(hwnd);

    MSG msg;
    while (GetMessageW(&msg, nullptr, 0, 0)) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    return 0;
}