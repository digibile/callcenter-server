/** Minimal RFC 4180 CSV parser (quoted fields, doubled quotes, CRLF/LF, optional BOM). Returns rows of strings. */
export function parseCsv(text) {
    const rows = [];
    let row = [], f = "", q = false;
    const s = text.replace(/^\uFEFF/, "");
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (q) {
            if (c === '"') {
                if (s[i + 1] === '"') {
                    f += '"';
                    i++;
                }
                else
                    q = false;
            }
            else
                f += c;
        }
        else if (c === '"')
            q = true;
        else if (c === ",") {
            row.push(f);
            f = "";
        }
        else if (c === "\n" || c === "\r") {
            if (c === "\r" && s[i + 1] === "\n")
                i++;
            row.push(f);
            f = "";
            if (row.some((x) => x !== "") || row.length > 1)
                rows.push(row);
            row = [];
        }
        else
            f += c;
    }
    if (f !== "" || row.length) {
        row.push(f);
        rows.push(row);
    }
    return rows;
}
