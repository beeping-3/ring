#include <windows.h>
#include <sodium.h>
#include <atomic>
#include <mutex>
#include <string>
#include <thread>
#include "wallet.h"

namespace {

std::mutex g_mutex;
WalletState g_wallet;
std::atomic<bool> g_busy{false};

HWND hAddr, hBal, hNodeUrl, hImportKey, hTo, hAmount, hData, hLog;
HWND hBtnCreate, hBtnImport, hBtnRefresh, hBtnSend, hBtnStake, hBtnUnstake;

constexpr UINT WM_APP_LOG = WM_APP + 1;
constexpr UINT WM_APP_BALANCE = WM_APP + 2;
constexpr UINT WM_APP_DONE = WM_APP + 3;

struct BalanceMsg {
    uint64_t bal = 0;
    uint64_t stk = 0;
};

HWND makeLabel(HWND parent, LPCWSTR text, int x, int y, int w, int h) {
    return CreateWindowExW(0, L"STATIC", text, WS_CHILD | WS_VISIBLE,
        x, y, w, h, parent, nullptr, GetModuleHandle(nullptr), nullptr);
}

HWND makeEdit(HWND parent, int x, int y, int w, int h, int maxLen = 0) {
    HWND hw = CreateWindowExW(WS_EX_CLIENTEDGE, L"EDIT", L"",
        WS_CHILD | WS_VISIBLE | WS_BORDER | ES_AUTOHSCROLL,
        x, y, w, h, parent, nullptr, GetModuleHandle(nullptr), nullptr);
    if (maxLen > 0) SendMessageW(hw, EM_SETLIMITTEXT, maxLen, 0);
    return hw;
}

HWND makeButton(HWND parent, LPCWSTR text, int x, int y, int w, int h, int id) {
    return CreateWindowExW(0, L"BUTTON", text,
        WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON,
        x, y, w, h, parent, reinterpret_cast<HMENU>(static_cast<INT_PTR>(id)),
        GetModuleHandle(nullptr), nullptr);
}

std::string getText(HWND hw) {
    int len = GetWindowTextLengthW(hw);
    if (len <= 0) return {};
    std::wstring ws(static_cast<size_t>(len) + 1, L'\0');
    GetWindowTextW(hw, &ws[0], len + 1);
    ws.resize(static_cast<size_t>(len));
    int n = WideCharToMultiByte(CP_UTF8, 0, ws.c_str(), len, nullptr, 0, nullptr, nullptr);
    if (n <= 0) return {};
    std::string s(static_cast<size_t>(n), '\0');
    WideCharToMultiByte(CP_UTF8, 0, ws.c_str(), len, &s[0], n, nullptr, nullptr);
    return s;
}

void setText(HWND hw, const std::string& s) {
    if (s.empty()) {
        SetWindowTextW(hw, L"");
        return;
    }
    int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
    if (n <= 0) return;
    std::wstring ws(static_cast<size_t>(n), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), &ws[0], n);
    SetWindowTextW(hw, ws.c_str());
}

void appendLog(const std::string& line) {
    int len = GetWindowTextLengthW(hLog);
    std::wstring cur;
    if (len > 0) {
        cur.resize(static_cast<size_t>(len) + 1, L'\0');
        GetWindowTextW(hLog, &cur[0], len + 1);
        cur.resize(static_cast<size_t>(len));
    }
    int n = MultiByteToWideChar(CP_UTF8, 0, line.data(), static_cast<int>(line.size()), nullptr, 0);
    std::wstring wline;
    if (n > 0) {
        wline.resize(static_cast<size_t>(n), L'\0');
        MultiByteToWideChar(CP_UTF8, 0, line.data(), static_cast<int>(line.size()), &wline[0], n);
    }
    if (!cur.empty()) cur += L"\r\n";
    cur += wline;
    SetWindowTextW(hLog, cur.c_str());
    SendMessageW(hLog, EM_SETSEL, cur.size(), cur.size());
    SendMessageW(hLog, EM_SCROLLCARET, 0, 0);
}

void postLog(HWND hwnd, const std::string& s) {
    PostMessageW(hwnd, WM_APP_LOG, 0, reinterpret_cast<LPARAM>(new std::string(s)));
}

void setControlsEnabled(bool enabled) {
    EnableWindow(hBtnCreate, enabled);
    EnableWindow(hBtnImport, enabled);
    EnableWindow(hBtnRefresh, enabled);
    EnableWindow(hBtnSend, enabled);
    EnableWindow(hBtnStake, enabled);
    EnableWindow(hBtnUnstake, enabled);
}

std::string nodeUrl() {
    std::string u = getText(hNodeUrl);
    while (!u.empty() && u.back() == '/') u.pop_back();
    return u.empty() ? "http://127.0.0.1:3001" : u;
}

void refreshWorker(HWND hwnd, std::string url) {
    g_busy.store(true);
    PostMessageW(hwnd, WM_APP_DONE, 0, 0);

    WalletState snap;
    {
        std::lock_guard<std::mutex> lk(g_mutex);
        snap = g_wallet;
    }
    if (snap.addr.empty()) {
        postLog(hwnd, "Create or import wallet first.");
        g_busy.store(false);
        PostMessageW(hwnd, WM_APP_DONE, 1, 0);
        return;
    }

    std::string err;
    if (walletRefresh(snap, url, err)) {
        {
            std::lock_guard<std::mutex> lk(g_mutex);
            g_wallet.balanceSat = snap.balanceSat;
            g_wallet.stakedSat = snap.stakedSat;
            g_wallet.nonce = snap.nonce;
        }
        PostMessageW(hwnd, WM_APP_BALANCE, 0, reinterpret_cast<LPARAM>(new BalanceMsg{snap.balanceSat, snap.stakedSat}));
        postLog(hwnd, "Balance refreshed.");
    } else {
        postLog(hwnd, "Refresh failed: " + err);
    }

    g_busy.store(false);
    PostMessageW(hwnd, WM_APP_DONE, 1, 0);
}

void sendWorker(HWND hwnd, std::string type, std::string to, uint64_t amountSat, std::string data, std::string url) {
    g_busy.store(true);
    PostMessageW(hwnd, WM_APP_DONE, 0, 0);

    WalletState snap;
    {
        std::lock_guard<std::mutex> lk(g_mutex);
        snap = g_wallet;
    }
    if (snap.addr.empty()) {
        postLog(hwnd, "Create or import wallet first.");
        g_busy.store(false);
        PostMessageW(hwnd, WM_APP_DONE, 1, 0);
        return;
    }

    std::string msg;
    bool ok = walletSend(snap, url, type, to, amountSat, data, msg);
    postLog(hwnd, msg);

    if (ok) {
        std::string err;
        if (walletRefresh(snap, url, err)) {
            {
                std::lock_guard<std::mutex> lk(g_mutex);
                g_wallet.balanceSat = snap.balanceSat;
                g_wallet.stakedSat = snap.stakedSat;
                g_wallet.nonce = snap.nonce;
            }
            PostMessageW(hwnd, WM_APP_BALANCE, 0, reinterpret_cast<LPARAM>(new BalanceMsg{snap.balanceSat, snap.stakedSat}));
        }
    }

    g_busy.store(false);
    PostMessageW(hwnd, WM_APP_DONE, 1, 0);
}

void doCreate(HWND hwnd) {
    if (g_busy.load()) return;
    WalletState created;
    walletCreate(created);
    {
        std::lock_guard<std::mutex> lk(g_mutex);
        g_wallet = created;
    }
    setText(hAddr, created.addr);
    postLog(hwnd, "Wallet created: " + created.addr);
}

void doImport(HWND hwnd) {
    if (g_busy.load()) return;
    std::string key = getText(hImportKey);
    while (!key.empty() && (key.back() == '\r' || key.back() == '\n' || key.back() == ' ')) key.pop_back();
    while (!key.empty() && (key.front() == ' ' || key.front() == '\t')) key.erase(key.begin());
    if (key.empty()) {
        postLog(hwnd, "Paste private key first.");
        return;
    }
    WalletState imported;
    if (!walletImport(imported, key)) {
        postLog(hwnd, "Invalid private key.");
        return;
    }
    {
        std::lock_guard<std::mutex> lk(g_mutex);
        g_wallet = imported;
    }
    setText(hAddr, imported.addr);
    postLog(hwnd, "Wallet imported: " + imported.addr);
    std::string url = nodeUrl();
    std::thread([hwnd, url]() { refreshWorker(hwnd, url); }).detach();
}

void doRefresh(HWND hwnd) {
    if (g_busy.load()) return;
    std::string url = nodeUrl();
    std::thread([hwnd, url]() { refreshWorker(hwnd, url); }).detach();
}

void doAction(HWND hwnd, const std::string& type) {
    if (g_busy.load()) return;
    std::string to = getText(hTo);
    std::string amtStr = getText(hAmount);
    std::string data = getText(hData);
    if (data.size() > 128) {
        postLog(hwnd, "Data exceeds 128 bytes.");
        return;
    }
    uint64_t amountSat = 0;
    if (!parseAmountToSat(amtStr, amountSat)) {
        postLog(hwnd, "Invalid amount.");
        return;
    }
    if (type == "transfer" && to.size() < 20) {
        postLog(hwnd, "Invalid recipient address.");
        return;
    }
    std::string addr;
    {
        std::lock_guard<std::mutex> lk(g_mutex);
        addr = g_wallet.addr;
    }
    std::string target = (type == "transfer") ? to : addr;
    std::string url = nodeUrl();
    std::thread([hwnd, type, target, amountSat, data, url]() {
        sendWorker(hwnd, type, target, amountSat, data, url);
    }).detach();
}

LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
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

            hBtnCreate = makeButton(hwnd, L"Create wallet", 20, 144, 160, 32, 1);
            hBtnRefresh = makeButton(hwnd, L"Refresh balance", 190, 144, 160, 32, 2);

            makeLabel(hwnd, L"To:", 20, 192, 40, 20);
            hTo = makeEdit(hwnd, 70, 188, 490, 24);

            makeLabel(hwnd, L"Amount:", 20, 224, 60, 20);
            hAmount = makeEdit(hwnd, 90, 220, 140, 24);

            makeLabel(hwnd, L"Data (max 128):", 250, 224, 120, 20);
            hData = makeEdit(hwnd, 380, 220, 180, 24, 128);

            hBtnSend = makeButton(hwnd, L"Send", 20, 256, 160, 32, 3);
            hBtnStake = makeButton(hwnd, L"Stake", 190, 256, 160, 32, 4);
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
            else if (id == 3) doAction(hwnd, "transfer");
            else if (id == 4) doAction(hwnd, "stake");
            else if (id == 5) doAction(hwnd, "unstake");
            else if (id == 6) doImport(hwnd);
            return 0;
        }
        case WM_APP_LOG: {
            auto* s = reinterpret_cast<std::string*>(lp);
            appendLog(*s);
            delete s;
            return 0;
        }
        case WM_APP_BALANCE: {
            auto* b = reinterpret_cast<BalanceMsg*>(lp);
            std::string line = "Balance: " + formatSat(b->bal) + "  |  Staked: " + formatSat(b->stk);
            setText(hBal, line);
            delete b;
            return 0;
        }
        case WM_APP_DONE: {
            setControlsEnabled(wp != 0);
            return 0;
        }
        case WM_CTLCOLORSTATIC:
        case WM_CTLCOLOREDIT: {
            HDC hdc = reinterpret_cast<HDC>(wp);
            SetTextColor(hdc, RGB(0, 0, 0));
            SetBkColor(hdc, RGB(255, 255, 255));
            return reinterpret_cast<LRESULT>(GetStockObject(WHITE_BRUSH));
        }
        case WM_DESTROY:
            PostQuitMessage(0);
            return 0;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

}

int WINAPI WinMain(HINSTANCE hInst, HINSTANCE, LPSTR, int nCmdShow) {
    if (sodium_init() < 0) return 1;

    WNDCLASSW wc{};
    wc.lpfnWndProc = WndProc;
    wc.hInstance = hInst;
    wc.hbrBackground = reinterpret_cast<HBRUSH>(GetStockObject(WHITE_BRUSH));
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
