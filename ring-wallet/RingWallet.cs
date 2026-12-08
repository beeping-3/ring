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

    TextBox txtNode, txtAddress, txtBalance, txtTo, txtAmount, txtData, txtStatus;
    RichTextBox txtUtxo, txtHistory;

    public RingWallet()
    {
        Text = "RING Wallet";
        ClientSize = new Size(1000, 620);
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Color.FromArgb(27, 27, 29);
        ForeColor = Color.FromArgb(216, 216, 220);
        Font = new Font("Consolas", 9f);

        int y = 12;
        AddLabel("Node URL", 12, y); txtNode = AddText(node, 12, y + 18, 420);
        y += 48;
        AddLabel("Address", 12, y); txtAddress = AddText("", 12, y + 18, 420, true);
        y += 48;
        AddLabel("Balance", 12, y); txtBalance = AddText("0", 12, y + 18, 200, true);
        y += 48;

        AddButton("New wallet", 12, y, 110, () => NewWallet());
        AddButton("Refresh", 128, y, 90, () => { var t = RefreshAll(); });
        AddButton("Export .ring", 224, y, 100, () => ExportWallet());
        AddButton("Import .ring", 330, y, 100, () => ImportWallet());
        y += 38;

        AddLabel("Send", 12, y);
        y += 18;
        txtTo = AddText("", 12, y, 420); SetPlaceholder(txtTo, "recipient address (64 hex)");
        y += 30;
        txtAmount = AddText("", 12, y, 140); SetPlaceholder(txtAmount, "amount");
        txtData = AddText("", 160, y, 272); txtData.MaxLength = 32; SetPlaceholder(txtData, "data (max 32)");
        y += 30;

        AddButton("Send", 12, y, 120, async () => await Send());
        y += 34;

        txtStatus = AddText("", 12, y, 420, true); txtStatus.Height = 22;
        y += 30;

        int ry = 12;
        AddLabel("UTXO", 448, ry);
        ry += 18;
        txtUtxo = AddRich("", 448, ry, 540, 160);
        ry += 170;
        
        AddButton("Sort ↑", 448, ry, 80, () => { var t = RenderHistory(true); });
        AddButton("Sort ↓", 536, ry, 80, () => { var t = RenderHistory(false); });
        AddLabel("History", 788, ry + 4);
        ry += 32;
        txtHistory = AddRich("", 448, ry, 540, 160);

        http.DefaultRequestHeaders.Add("User-Agent", "RingWallet/1.0");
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

    void NewWallet()
    {
        phrase = RandomPhrase(); address = Sha256Hex(phrase);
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
            if (Sha256Hex(ph) != ad) { SetStatus("Address mismatch", Color.FromArgb(224, 107, 107)); return; }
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
        var inputs = GetArr(tx, "inputs");
        
        bool involves = to == address;
        if (!involves && outputs != null)
        {
            foreach (Dictionary<string, object> o in outputs)
            {
                if (GetStr(o, "address") == address) { involves = true; break; }
            }
        }
        if (!involves && inputs != null)
        {
            foreach (Dictionary<string, object> i in inputs)
            {
                var itxid = GetStr(i, "tx");
                if (itxid != null)
                {
                    involves = true;
                    break;
                }
            }
        }
        if (!involves) return;

        string line;
        if (to == address && outputs != null)
        {
            decimal amt = 0;
            foreach (Dictionary<string, object> o in outputs)
                if (GetStr(o, "address") == address) amt = GetDec(o, "amount");
            line = (blockIdx < 0 ? "mempool" : "block " + blockIdx) + " | in: +" + amt;
        }
        else
        {
            decimal amt = 0;
            if (outputs != null)
            {
                foreach (Dictionary<string, object> o in outputs)
                    if (GetStr(o, "address") != address) { amt = GetDec(o, "amount"); break; }
            }
            line = (blockIdx < 0 ? "mempool" : "block " + blockIdx) + " | out: -" + amt;
        }
        
        var data = GetStr(tx, "data");
        var txid = GetStr(tx, "id");
        rows.Add(new Tuple<int, string, string, string>(blockIdx, line, txid, data));
    }

    string ToJsonArray(List<Dictionary<string, object>> list)
    {
        var sb = new StringBuilder("[");
        for (int i = 0; i < list.Count; i++)
        {
            var d = list[i];
            sb.Append("{");
            int j = 0;
            foreach (var kv in d)
            {
                sb.Append("\"").Append(kv.Key).Append("\":");
                if (kv.Value is decimal)
                    sb.Append(Convert.ToDecimal(kv.Value).ToString(System.Globalization.CultureInfo.InvariantCulture));
                else if (kv.Value is int || kv.Value is long || kv.Value is double)
                    sb.Append(kv.Value.ToString());
                else
                    sb.Append("\"").Append(kv.Value).Append("\"");
                
                if (++j < d.Count) sb.Append(",");
            }
            sb.Append("}");
            if (i < list.Count - 1) sb.Append(",");
        }
        sb.Append("]");
        return sb.ToString();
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
        
        var data = txtData.Text.Trim();
        if (data == "data (max 32)") data = "";
        if (!string.IsNullOrEmpty(data) && (data.Length > 32 || !Regex.IsMatch(data, "^[a-zA-Z0-9]+$")))
        { SetStatus("Bad data", Color.FromArgb(224, 107, 107)); return; }

        busy = true;
        SetStatus("Sending...");

        try
        {
            var u = await GetJson("/utxo?address=" + Uri.EscapeDataString(address));
            var list = u == null ? null : GetArr(u, "utxo");
            if (list == null || list.Count == 0) { SetStatus("No UTXO", Color.FromArgb(224, 107, 107)); return; }

            var inputs = new List<Dictionary<string, object>>();
            decimal sum = 0;
            Dictionary<string, object> tx = null;
            decimal fee = 0;
            decimal change = 0;

            foreach (Dictionary<string, object> x in list)
            {
                var key = GetStr(x, "key");
                var parts = key.Split(':');
                inputs.Add(new Dictionary<string, object> { { "tx", parts[0] }, { "index", int.Parse(parts[1]) }, { "proof", phrase } });
                sum += GetDec(x, "amount");

                int currentSize = 0;
                int iterations = 0;
                
                while (iterations < 5)
                {
                    iterations++;
                    var outputs = new List<Dictionary<string, object>> { new Dictionary<string, object> { { "address", to }, { "amount", amount } } };
                    if (change > 0) outputs.Add(new Dictionary<string, object> { { "address", address }, { "amount", change } });
                    
                    tx = new Dictionary<string, object> { { "type", "transfer" }, { "inputs", inputs }, { "outputs", outputs } };
                    if (!string.IsNullOrEmpty(data)) tx["data"] = data;
                    else tx.Remove("data");
                    
                    var inputsStr = string.Join(",", inputs.Select(i => (GetStr(i, "tx") ?? "") + ":" + FmtNum(GetField(i, "index"))).ToArray());
                    var outputsStr = string.Join(",", outputs.Select(o => (GetStr(o, "address") ?? "") + ":" + FmtNum(GetField(o, "amount"))).ToArray());
                    var idStr = "transfer" + "|" + "" + "|" + "" + "|" + "" + "|" + "" + "|" + inputsStr + "|" + outputsStr + "|" + data;
                    tx["id"] = Sha256Hex(idStr);
                    
                    var size = json.Serialize(tx).Length;
                    var targetFee = Math.Max(0.0001m, Math.Round(0.0001m * size, 8));
                    
                    if (targetFee == fee && change >= 0 && currentSize == size) break;
                    
                    fee = targetFee;
                    currentSize = size;
                    change = Math.Round(sum - amount - fee, 8);
                }

                if (sum >= amount + fee) break;
            }

            if (tx == null || change < 0 || sum < amount + fee) { SetStatus("Insufficient funds", Color.FromArgb(224, 107, 107)); return; }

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
            txtData.Text = "data (max 32)"; txtData.ForeColor = Color.FromArgb(122, 122, 130);
            await RefreshAll();
        }
        finally { busy = false; }
    }

    [STAThread]
    static void Main(string[] args)
    {
        if (args.Length > 0) node = args[0].TrimEnd('/');
        Application.EnableVisualStyles();
        Application.Run(new RingWallet());
    }
}