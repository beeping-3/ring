using System;
using System.Collections;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

public class RingWallet : Form
{
    static readonly HttpClient http = new HttpClient { Timeout = TimeSpan.FromSeconds(15) };
    static readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };

    static string node = "http://localhost:3001";
    static string phrase = null, address = null;
    static bool busy = false;
    static decimal feePerByte = 0.00001m, minFee = 0.0001m;
    static int dataMax = 128;

    TextBox txtNode, txtAddress, txtBalance, txtTo, txtAmount, txtData, txtStatus;
    RichTextBox txtUtxo, txtHistory;
    Label lblKeysLeft;

    const int SUB_LEAVES = 16, TOP_SUBS = 16, SUB_DEPTH = 4, TOP_DEPTH = 4;
    const int OTS_CHAINS = 64, OTS_LEN = 16, OTS_VAL = 16;
    const int TOTAL_KEYS = SUB_LEAVES * TOP_SUBS;

    public RingWallet()
    {
        Text = "RING Wallet";
        ClientSize = new Size(1000, 620);
        this.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Color.FromArgb(27, 27, 29);
        ForeColor = Color.FromArgb(216, 216, 220);
        Font = new Font("Consolas", 9f);

        int y = 12;
        var warn = new Label
        {
            Left = 12, Top = y, Width = 960, Height = 70,
            ForeColor = Color.FromArgb(230, 230, 234),
            BackColor = Color.FromArgb(42, 30, 30),
            BorderStyle = BorderStyle.FixedSingle,
            Padding = new Padding(8),
            Text = "Warning: This wallet uses one-time signatures. Each transfer consumes one key and cannot be reused. When keys run out, you must create a new wallet and move funds.\r\nKeys left: 0 / 256\r\nTo keep your balance safe, export the .ring file and keep the secret phrase offline."
        };
        Controls.Add(warn);
        lblKeysLeft = warn;
        y += 80;

        AddLabel("Node URL", 12, y); txtNode = AddText(node, 12, y + 18, 420);
        y += 48;
        AddLabel("Address", 12, y); txtAddress = AddText("", 12, y + 18, 420, true);
        y += 48;
        AddLabel("Balance", 12, y); txtBalance = AddText("0", 12, y + 18, 200, true);
        y += 48;

        AddButton("New wallet", 12, y, 110, () => NewWallet());
        AddButton("Refresh", 128, y, 90, async () => await RefreshAll());
        AddButton("Export .ring", 224, y, 100, () => ExportWallet());
        AddButton("Import .ring", 330, y, 100, () => ImportWallet());
        y += 38;

        AddLabel("Send", 12, y);
        y += 18;
        txtTo = AddText("", 12, y, 420); SetPlaceholder(txtTo, "recipient address (64 hex)");
        y += 30;
        txtAmount = AddText("", 12, y, 140); SetPlaceholder(txtAmount, "amount");
        txtData = AddText("", 160, y, 272); txtData.MaxLength = dataMax; SetPlaceholder(txtData, "data (max 128)");
        y += 30;

        AddButton("Send", 12, y, 120, async () => await Send());
        y += 34;

        txtStatus = AddText("", 12, y, 420, true); txtStatus.Height = 22;
        y += 30;

        int ry = 92;
        AddLabel("UTXO", 448, ry);
        ry += 18;
        txtUtxo = AddRich("", 448, ry, 540, 130);
        ry += 140;

        AddButton("Sort old-new", 448, ry, 110, async () => await RenderHistory(true));
        AddButton("Sort new-old", 566, ry, 110, async () => await RenderHistory(false));
        ry += 32;

        AddLabel("History", 448, ry);
        ry += 18;
        txtHistory = AddRich("", 448, ry, 540, 130);

        http.DefaultRequestHeaders.Add("User-Agent", "RingWallet/1.0");
    }

    void UpdateKeysLeft(int left)
    {
        if (lblKeysLeft.InvokeRequired) { lblKeysLeft.Invoke(new Action(() => UpdateKeysLeft(left))); return; }
        lblKeysLeft.Text = "Warning: This wallet uses one-time signatures. Each transfer consumes one key and cannot be reused. When keys run out, you must create a new wallet and move funds.\r\nKeys left: " + left + " / 256\r\nTo keep your balance safe, export the .ring file and keep the secret phrase offline.";
    }

    void SetStatus(string s, Color? c = null)
    {
        if (txtStatus.InvokeRequired) { txtStatus.Invoke(new Action(() => SetStatus(s, c))); return; }
        txtStatus.Text = s;
        txtStatus.ForeColor = c.HasValue ? c.Value : Color.FromArgb(154, 154, 162);
    }

    void AddLabel(string text, int x, int y) { Controls.Add(new Label { Text = text, Left = x, Top = y, Width = 200, Height = 16, ForeColor = Color.FromArgb(154, 154, 162) }); }

    TextBox AddText(string text, int x, int y, int w, bool readOnly = false)
    {
        var t = new TextBox { Text = text, Left = x, Top = y, Width = w, Height = 22, BackColor = Color.FromArgb(36, 36, 39), ForeColor = Color.FromArgb(230, 230, 234), BorderStyle = BorderStyle.FixedSingle, ReadOnly = readOnly };
        Controls.Add(t); return t;
    }

    RichTextBox AddRich(string text, int x, int y, int w, int h)
    {
        var t = new RichTextBox { Text = text, Left = x, Top = y, Width = w, Height = h, BackColor = Color.FromArgb(21, 21, 23), ForeColor = Color.FromArgb(184, 184, 190), BorderStyle = BorderStyle.FixedSingle, ReadOnly = true, WordWrap = true };
        Controls.Add(t); return t;
    }

    void AddButton(string text, int x, int y, int w, Action a)
    {
        var b = new Button { Text = text, Left = x, Top = y, Width = w, Height = 26, BackColor = Color.FromArgb(46, 46, 52), ForeColor = Color.FromArgb(230, 230, 234), FlatStyle = FlatStyle.Flat };
        b.FlatAppearance.BorderColor = Color.FromArgb(58, 58, 66);
        b.Click += (s, e) => a();
        Controls.Add(b);
    }

    void SetPlaceholder(TextBox t, string placeholder)
    {
        t.ForeColor = Color.FromArgb(122, 122, 130); t.Text = placeholder;
        t.Enter += delegate { if (t.Text == placeholder) { t.Text = ""; t.ForeColor = Color.FromArgb(230, 230, 234); } };
        t.Leave += delegate { if (string.IsNullOrEmpty(t.Text)) { t.Text = placeholder; t.ForeColor = Color.FromArgb(122, 122, 130); } };
    }

    static string Sha256Hex(string s)
    {
        using (var sha = SHA256.Create())
        {
            var bytes = sha.ComputeHash(Encoding.UTF8.GetBytes(s));
            return string.Concat(bytes.Select(b => b.ToString("x2")));
        }
    }

    static string RandomPhrase()
    {
        var buf = new byte[32];
        using (var rng = new RNGCryptoServiceProvider()) rng.GetBytes(buf);
        return string.Concat(buf.Select(b => b.ToString("x2")));
    }

    async Task<Dictionary<string, object>> GetJson(string path)
    {
        try { return json.Deserialize<Dictionary<string, object>>(await http.GetStringAsync(node + path)); }
        catch { return null; }
    }

    async Task<Dictionary<string, object>> PostJson(string path, object body)
    {
        try
        {
            var content = new StringContent(json.Serialize(body), Encoding.UTF8, "application/json");
            var resp = await http.PostAsync(node + path, content);
            var s = await resp.Content.ReadAsStringAsync();
            return json.Deserialize<Dictionary<string, object>>(s);
        }
        catch { return null; }
    }

    static object GetField(Dictionary<string, object> d, string key)
    {
        if (d == null) return null;
        if (!d.ContainsKey(key)) return null;
        return d[key];
    }

    static string GetStr(Dictionary<string, object> d, string key)
    {
        var v = GetField(d, key);
        return v == null ? null : v.ToString();
    }

    static decimal GetDec(Dictionary<string, object> d, string key)
    {
        var v = GetField(d, key);
        if (v == null) return 0m;
        if (v is decimal) return (decimal)v;
        if (v is int) return (int)v;
        if (v is long) return (long)v;
        if (v is double) return (decimal)(double)v;
        decimal r;
        if (decimal.TryParse(v.ToString(), System.Globalization.NumberStyles.Any, System.Globalization.CultureInfo.InvariantCulture, out r)) return r;
        return 0m;
    }

    static ArrayList GetArr(Dictionary<string, object> d, string key)
    {
        var v = GetField(d, key);
        return v as ArrayList;
    }

    static byte[] Sha256Bytes(byte[] data)
    {
        using (var sha = SHA256.Create()) return sha.ComputeHash(data);
    }

    static string BytesToHex(byte[] b)
    {
        var sb = new StringBuilder(b.Length * 2);
        foreach (var x in b) sb.Append(x.ToString("x2"));
        return sb.ToString();
    }

    static string treePhrase = null;
    static byte[][][] topLevels;

    static byte[] Sha256Half(byte[] data)
    {
        var h = Sha256Bytes(data);
        var r = new byte[OTS_VAL];
        Array.Copy(h, r, OTS_VAL);
        return r;
    }

    static byte[] OtsChainValue(string phrase, int idx, int i, int steps)
    {
        var v = Sha256Bytes(Encoding.UTF8.GetBytes(phrase + ":" + idx + ":" + i + ":0"));
        Array.Resize(ref v, OTS_VAL);
        for (int k = 0; k < steps; k++) v = Sha256Half(v);
        return v;
    }

    static byte[] LeafPub(string phrase, int idx)
    {
        var parts = new byte[OTS_CHAINS][];
        for (int j = 0; j < OTS_CHAINS; j++) parts[j] = OtsChainValue(phrase, idx, j, OTS_LEN);
        return parts.SelectMany(x => x).ToArray();
    }

    static byte[] LeafHash(string phrase, int idx)
    {
        return Sha256Bytes(LeafPub(phrase, idx));
    }

    static byte[][][] BuildLevels(List<byte[]> leaves)
    {
        var levelsAll = new List<byte[][]> { leaves.ToArray() };
        while (levelsAll[levelsAll.Count - 1].Length > 1)
        {
            var cur = levelsAll[levelsAll.Count - 1];
            var next = new byte[cur.Length / 2][];
            for (int i = 0; i < cur.Length; i += 2)
            {
                var cat = new byte[cur[i].Length + cur[i + 1].Length];
                Array.Copy(cur[i], 0, cat, 0, cur[i].Length);
                Array.Copy(cur[i + 1], 0, cat, cur[i].Length, cur[i + 1].Length);
                next[i / 2] = Sha256Bytes(cat);
            }
            levelsAll.Add(next);
        }
        return levelsAll.ToArray();
    }

    static byte[] SubtreeRoot(string phrase, int t)
    {
        var leaves = new List<byte[]>();
        for (int k = 0; k < SUB_LEAVES; k++) leaves.Add(LeafHash(phrase, t * SUB_LEAVES + k));
        var levels = BuildLevels(leaves);
        return levels[levels.Length - 1][0];
    }

    static void BuildTree(string phrase)
    {
        if (treePhrase == phrase) return;
        var roots = new List<byte[]>();
        for (int t = 0; t < TOP_SUBS; t++) roots.Add(SubtreeRoot(phrase, t));
        topLevels = BuildLevels(roots);
        treePhrase = phrase;
    }

    static byte[] HexToBytes(string hex)
    {
        var b = new byte[hex.Length / 2];
        for (int i = 0; i < b.Length; i++) b[i] = Convert.ToByte(hex.Substring(i * 2, 2), 16);
        return b;
    }

    static string AddressFromPhrase(string phrase)
    {
        BuildTree(phrase);
        return BytesToHex(Sha256Bytes(topLevels[topLevels.Length - 1][0]));
    }

    static string MerkleProofHex(string phrase, int idx)
    {
        BuildTree(phrase);
        int t = idx / SUB_LEAVES, k = idx % SUB_LEAVES;
        var leaves = new List<byte[]>();
        for (int j = 0; j < SUB_LEAVES; j++) leaves.Add(LeafHash(phrase, t * SUB_LEAVES + j));
        var levels = BuildLevels(leaves);
        var sb = new StringBuilder();
        for (int i = 0; i < SUB_DEPTH; i++) sb.Append(BytesToHex(levels[i][(k >> i) ^ 1]));
        for (int i = 0; i < TOP_DEPTH; i++) sb.Append(BytesToHex(topLevels[i][(t >> i) ^ 1]));
        return sb.ToString();
    }

    static string WotsSignLeaf(string phrase, int idx, string canon)
    {
        var digest = Sha256Bytes(Encoding.UTF8.GetBytes(canon));
        var parts = new byte[OTS_CHAINS][];
        for (int j = 0; j < OTS_CHAINS; j++)
        {
            var b = digest[j >> 1];
            int digit = (j & 1) == 0 ? b >> 4 : b & 15;
            parts[j] = OtsChainValue(phrase, idx, j, digit);
        }
        return BytesToHex(parts.SelectMany(x => x).ToArray());
    }

    static string RootFromTxParts(string pubHex, string mproofHex, int pubIdx)
    {
        if (pubIdx < 0 || pubIdx >= TOTAL_KEYS || mproofHex.Length != (SUB_DEPTH + TOP_DEPTH) * 64) return null;
        var h = Sha256Bytes(HexToBytes(pubHex));
        var mp = HexToBytes(mproofHex);
        for (int i = 0; i < SUB_DEPTH; i++)
        {
            var p = new byte[32];
            Array.Copy(mp, i * 32, p, 0, 32);
            var cat = new byte[64];
            if (((pubIdx >> i) & 1) == 0) { Array.Copy(h, 0, cat, 0, 32); Array.Copy(p, 0, cat, 32, 32); }
            else { Array.Copy(p, 0, cat, 0, 32); Array.Copy(h, 0, cat, 32, 32); }
            h = Sha256Bytes(cat);
        }
        int t = pubIdx / SUB_LEAVES;
        for (int i = 0; i < TOP_DEPTH; i++)
        {
            var p = new byte[32];
            Array.Copy(mp, (SUB_DEPTH + i) * 32, p, 0, 32);
            var cat = new byte[64];
            if (((t >> i) & 1) == 0) { Array.Copy(h, 0, cat, 0, 32); Array.Copy(p, 0, cat, 32, 32); }
            else { Array.Copy(p, 0, cat, 0, 32); Array.Copy(h, 0, cat, 32, 32); }
            h = Sha256Bytes(cat);
        }
        return BytesToHex(Sha256Bytes(h));
    }

    async Task<HashSet<int>> ScanUsedPubIdx()
    {
        var used = new HashSet<int>();
        var c = await GetJson("/chain");
        var mp = await GetJson("/mempool");
        var txs = new List<Dictionary<string, object>>();
        if (c != null && c.ContainsKey("chain"))
            foreach (Dictionary<string, object> b in (ArrayList)c["chain"])
            {
                var arr = GetArr(b, "txs");
                if (arr != null) foreach (Dictionary<string, object> tx in arr) if (GetStr(tx, "type") == "transfer") txs.Add(tx);
            }
        if (mp != null && mp.ContainsKey("mempool"))
            foreach (Dictionary<string, object> tx in (ArrayList)mp["mempool"]) if (GetStr(tx, "type") == "transfer") txs.Add(tx);
        foreach (var tx in txs)
        {
            var pub = GetStr(tx, "pub");
            var mproof = GetStr(tx, "mproof");
            var idxObj = GetField(tx, "pubIdx");
            if (pub == null || mproof == null || idxObj == null) continue;
            int pubIdx;
            try { pubIdx = Convert.ToInt32(idxObj); } catch { continue; }
            if (used.Contains(pubIdx)) continue;
            if (RootFromTxParts(pub, mproof, pubIdx) == address) used.Add(pubIdx);
        }
        return used;
    }

    void NewWallet()
    {
        phrase = RandomPhrase(); address = AddressFromPhrase(phrase);
        txtAddress.Text = address;
        SetStatus("New wallet created", Color.FromArgb(107, 196, 138));
        MessageBox.Show("SECRET PHRASE:\n\n" + phrase + "\n\nAddress:\n" + address, "New wallet");
        var t = RefreshAll();
    }

    void ExportWallet()
    {
        if (phrase == null) { SetStatus("No wallet", Color.FromArgb(224, 107, 107)); return; }
        var obj = new Dictionary<string, object> { { "type", "ring-wallet" }, { "version", 1 }, { "address", address }, { "phrase", phrase } };
        var dlg = new SaveFileDialog { FileName = address.Substring(0, 12) + ".ring", Filter = "RING wallet|*.ring" };
        if (dlg.ShowDialog() == DialogResult.OK) { File.WriteAllText(dlg.FileName, json.Serialize(obj)); }
    }

    void ImportWallet()
    {
        var dlg = new OpenFileDialog { Filter = "RING wallet|*.ring" };
        if (dlg.ShowDialog() != DialogResult.OK) return;
        try
        {
            var d = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(dlg.FileName));
            var ph = GetStr(d, "phrase");
            var ad = GetStr(d, "address");
            if (ph == null || ad == null) { SetStatus("Invalid file", Color.FromArgb(224, 107, 107)); return; }
            if (AddressFromPhrase(ph) != ad) { SetStatus("Address mismatch", Color.FromArgb(224, 107, 107)); return; }
            phrase = ph; address = ad; txtAddress.Text = address;
            SetStatus("Imported", Color.FromArgb(107, 196, 138));
            var t = RefreshAll();
        }
        catch (Exception ex) { SetStatus("Error: " + ex.Message, Color.FromArgb(224, 107, 107)); }
    }

    async Task RefreshAll()
    {
        if (!string.IsNullOrEmpty(txtNode.Text)) node = txtNode.Text.TrimEnd('/');
        if (address == null) return;

        var s = await GetJson("/stats");
        if (s != null && GetField(s, "ok") is bool && (bool)GetField(s, "ok"))
        {
            var fpb = GetDec(s, "feePerByte");
            var mf = GetDec(s, "minFee");
            var dm = (int)GetDec(s, "dataMax");
            if (fpb > 0) feePerByte = fpb;
            if (mf > 0) minFee = mf;
            if (dm > 0) { dataMax = dm; txtData.MaxLength = dm; }
        }

        var b = await GetJson("/balance?address=" + Uri.EscapeDataString(address));
        if (b != null) { txtBalance.Text = GetDec(b, "balance").ToString(System.Globalization.CultureInfo.InvariantCulture); }

        var u = await GetJson("/utxo?address=" + Uri.EscapeDataString(address));
        txtUtxo.Clear();
        if (u != null)
        {
            var list = GetArr(u, "utxo");
            if (list == null || list.Count == 0) txtUtxo.Text = "no utxo";
            else
            {
                var rows = new List<string>();
                foreach (Dictionary<string, object> x in list) rows.Add(GetStr(x, "key") + " -> " + GetDec(x, "amount"));
                txtUtxo.Text = string.Join("\n", rows.ToArray());
            }
        }

        var used = await ScanUsedPubIdx();
        UpdateKeysLeft(Math.Max(0, TOTAL_KEYS - used.Count));

        await RenderHistory(false);
    }

    async Task RenderHistory(bool asc)
    {
        txtHistory.Clear();
        if (address == null) return;
        var c = await GetJson("/chain");
        var mp = await GetJson("/mempool");
        if (c == null && mp == null) return;

        var rows = new List<Tuple<int, string, string, string>>();

        var chainArr = c == null ? null : GetArr(c, "chain");
        if (chainArr != null)
        {
            foreach (Dictionary<string, object> b in chainArr)
            {
                var blockIdx = Convert.ToInt32(GetDec(b, "index"));
                var txsArr = GetArr(b, "txs");
                if (txsArr == null) continue;
                foreach (Dictionary<string, object> tx in txsArr)
                {
                    ProcessTx(tx, blockIdx, rows);
                }
            }
        }

        var mpArr = mp == null ? null : GetArr(mp, "mempool");
        if (mpArr != null)
        {
            foreach (Dictionary<string, object> tx in mpArr)
            {
                ProcessTx(tx, -1, rows);
            }
        }

        rows.Sort((a, b) => asc ? a.Item1.CompareTo(b.Item1) : b.Item1.CompareTo(a.Item1));
        var lines = new List<string>();
        var seen = new HashSet<string>();
        foreach (var r in rows)
        {
            if (r.Item3 == null) continue;
            if (seen.Contains(r.Item3)) continue;
            seen.Add(r.Item3);
            lines.Add(r.Item2);
            if (r.Item4 != null)
            {
                var rr = await PostJson("/data", new Dictionary<string, object> { { "txId", r.Item3 }, { "address", address } });
                if (rr != null)
                {
                    var ok = GetField(rr, "ok");
                    if (ok != null && ok is bool && (bool)ok)
                        lines.Add("    data: " + GetStr(rr, "data"));
                }
            }
        }
        txtHistory.Text = lines.Count == 0 ? "no transfers" : string.Join("\n", lines.ToArray());
    }

    void ProcessTx(Dictionary<string, object> tx, int blockIdx, List<Tuple<int, string, string, string>> rows)
    {
        var type = GetStr(tx, "type");
        if (type != "transfer") return;
        var to = GetStr(tx, "to");
        var outputs = GetArr(tx, "outputs");

        bool involves = to == address;
        if (!involves && outputs != null)
        {
            foreach (Dictionary<string, object> o in outputs)
            {
                if (GetStr(o, "address") == address) { involves = true; break; }
            }
        }
        if (!involves) return;

        string line;
        if (outputs != null)
        {
            decimal amtIn = 0, amtOut = 0;
            bool hasIn = false;
            foreach (Dictionary<string, object> o in outputs)
            {
                if (GetStr(o, "address") == address) { amtIn = GetDec(o, "amount"); hasIn = true; }
                else if (amtOut == 0) amtOut = GetDec(o, "amount");
            }
            var where = (blockIdx < 0 ? "mempool" : "block " + blockIdx);
            if (hasIn) line = where + " | in: +" + amtIn;
            else line = where + " | out: -" + amtOut;
        }
        else return;

        var data = GetStr(tx, "data");
        var txid = GetStr(tx, "id");
        rows.Add(new Tuple<int, string, string, string>(blockIdx, line, txid, data));
    }

    static string FmtDec(decimal d)
    {
        var s = d.ToString(System.Globalization.CultureInfo.InvariantCulture);
        if (s.Contains("."))
        {
            s = s.TrimEnd('0').TrimEnd('.');
            if (s == "" || s == "-") s = "0";
        }
        return s;
    }

    static string FmtNum(object v)
    {
        if (v == null) return "";
        if (v is decimal) return FmtDec((decimal)v);
        if (v is int || v is long) return Convert.ToInt64(v).ToString(System.Globalization.CultureInfo.InvariantCulture);
        if (v is double) return FmtDec((decimal)(double)v);
        return v.ToString();
    }

    static string CanonTx(Dictionary<string, object> tx)
    {
        var inputsStr = "";
        if (tx.ContainsKey("inputs") && tx["inputs"] is IEnumerable)
        {
            var parts = new List<string>();
            foreach (object io in (IEnumerable)tx["inputs"])
            {
                var i = (Dictionary<string, object>)io;
                var itx = i.ContainsKey("tx") && i["tx"] != null ? i["tx"].ToString() : "";
                var idx = i.ContainsKey("index") ? FmtNum(i["index"]) : "";
                parts.Add(itx + ":" + idx);
            }
            inputsStr = string.Join(",", parts.ToArray());
        }
        var outputsStr = "";
        if (tx.ContainsKey("outputs") && tx["outputs"] is IEnumerable)
        {
            var parts = new List<string>();
            foreach (object oo in (IEnumerable)tx["outputs"])
            {
                var o = (Dictionary<string, object>)oo;
                var oa = o.ContainsKey("address") && o["address"] != null ? o["address"].ToString() : "";
                parts.Add(oa + ":" + FmtNum(o.ContainsKey("amount") ? o["amount"] : null));
            }
            outputsStr = string.Join(",", parts.ToArray());
        }
        var from = tx.ContainsKey("from") && tx["from"] != null ? tx["from"].ToString() : "";
        var to = tx.ContainsKey("to") && tx["to"] != null ? tx["to"].ToString() : "";
        var nonce = tx.ContainsKey("nonce") && tx["nonce"] != null ? FmtNum(tx["nonce"]) : "";
        var amount = "";
        object am;
        if (tx.TryGetValue("amount", out am) && (am is decimal || am is int || am is long || am is double)) amount = FmtNum(am);
        var data = tx.ContainsKey("data") && tx["data"] != null ? tx["data"].ToString() : "";
        return tx["type"].ToString() + "|" + from + "|" + to + "|" + amount + "|" + nonce + "|" + inputsStr + "|" + outputsStr + "|" + data;
    }

    static bool ValidData(string data, int maxLen)
    {
        if (string.IsNullOrEmpty(data)) return true;
        if (data.Length > maxLen) return false;
        foreach (char c in data)
        {
            if (c < 0x20 || c == 0x7F) return false;
        }
        return true;
    }

    async Task Send()
    {
        if (busy) return;
        if (phrase == null) { SetStatus("No wallet", Color.FromArgb(224, 107, 107)); return; }

        var to = txtTo.Text.Trim();
        if (to == "recipient address (64 hex)") to = "";
        if (to.Length != 64) { SetStatus("Bad recipient", Color.FromArgb(224, 107, 107)); return; }

        decimal amount;
        var amountStr = txtAmount.Text.Trim();
        if (amountStr == "amount") amountStr = "";
        if (!decimal.TryParse(amountStr, System.Globalization.NumberStyles.Any, System.Globalization.CultureInfo.InvariantCulture, out amount) || amount <= 0) { SetStatus("Bad amount", Color.FromArgb(224, 107, 107)); return; }
        amount = Math.Round(amount, 8);

        var data = txtData.Text;
        if (data == "data (max " + dataMax + ")") data = "";
        if (!ValidData(data, dataMax))
        { SetStatus("Bad data", Color.FromArgb(224, 107, 107)); return; }

        busy = true;
        SetStatus("Sending...");

        try
        {
            var u = await GetJson("/utxo?address=" + Uri.EscapeDataString(address));
            var list = u == null ? null : GetArr(u, "utxo");
            if (list == null || list.Count == 0) { SetStatus("No UTXO", Color.FromArgb(224, 107, 107)); return; }

            SetStatus("Building signature...");
            BuildTree(phrase);
            var used = await ScanUsedPubIdx();
            int pubIdx = -1;
            for (int i = 0; i < TOTAL_KEYS; i++) { if (!used.Contains(i)) { pubIdx = i; break; } }
            if (pubIdx < 0) { SetStatus("One-time keys exhausted for this address", Color.FromArgb(224, 107, 107)); return; }
            var pub = BytesToHex(LeafPub(phrase, pubIdx));
            var mproof = MerkleProofHex(phrase, pubIdx);

            var inputs = new List<Dictionary<string, object>>();
            decimal sum = 0;
            Dictionary<string, object> tx = null;
            decimal fee = 0;
            decimal change = 0;

            foreach (Dictionary<string, object> x in list)
            {
                var key = GetStr(x, "key");
                var parts = key.Split(':');
                inputs.Add(new Dictionary<string, object> { { "tx", parts[0] }, { "index", int.Parse(parts[1]) } });
                sum += GetDec(x, "amount");

                int currentSize = 0;
                int iterations = 0;

                while (iterations < 5)
                {
                    iterations++;
                    var outputs = new List<Dictionary<string, object>> { new Dictionary<string, object> { { "address", to }, { "amount", amount } } };
                    if (change > 0) outputs.Add(new Dictionary<string, object> { { "address", address }, { "amount", change } });

                    tx = new Dictionary<string, object> { { "type", "transfer" }, { "inputs", inputs }, { "outputs", outputs }, { "pub", pub }, { "sig", new string('0', 2048) }, { "mproof", mproof }, { "pubIdx", pubIdx } };
                    if (!string.IsNullOrEmpty(data)) tx["data"] = data;
                    else tx.Remove("data");

                    tx["id"] = Sha256Hex(CanonTx(tx));

                    var size = json.Serialize(tx).Length;
                    var targetFee = Math.Max(minFee, Math.Round(feePerByte * size, 8));

                    if (targetFee == fee && change >= 0 && currentSize == size) break;

                    fee = targetFee;
                    currentSize = size;
                    change = Math.Round(sum - amount - fee, 8);
                }

                if (sum >= amount + fee) break;
            }

            if (tx == null || change < 0 || sum < amount + fee) { SetStatus("Insufficient funds", Color.FromArgb(224, 107, 107)); return; }

            tx["sig"] = WotsSignLeaf(phrase, pubIdx, CanonTx(tx));
            tx["id"] = Sha256Hex(CanonTx(tx));

            var r = await PostJson("/tx", new Dictionary<string, object> { { "tx", tx } });

            if (r == null) { SetStatus("Node unreachable", Color.FromArgb(224, 107, 107)); return; }
            var ok = GetField(r, "ok");
            if (ok == null || !(ok is bool) || !(bool)ok)
            {
                var errStr = GetStr(r, "error");
                SetStatus("Rejected: " + (errStr ?? "rejected"), Color.FromArgb(224, 107, 107));
                return;
            }

            SetStatus("Sent, fee " + GetDec(r, "fee") + ", size " + GetDec(r, "size"), Color.FromArgb(107, 196, 138));

            txtAmount.Text = "amount"; txtAmount.ForeColor = Color.FromArgb(122, 122, 130);
            txtData.Text = ""; txtData.ForeColor = Color.FromArgb(122, 122, 130);

            var t = RefreshAll();
        }
        finally
        {
            busy = false;
        }
    }

    [STAThread]
    static void Main()
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new RingWallet());
    }
}