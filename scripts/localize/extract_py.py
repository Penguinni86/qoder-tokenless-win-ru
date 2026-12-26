import io, json, sys, tokenize, ast

CJK = lambda s: any('\u4e00' <= ch <= '\u9fff' or '\u3000' <= ch <= '\u303f' or '\uff00' <= ch <= '\uffef' for ch in s)

def extract(path):
    with open(path, 'r', encoding='utf-8') as f:
        src = f.read()
    toks = list(tokenize.generate_tokens(io.StringIO(src).readline))
    items = []
    for t in toks:
        tt = tokenize.tok_name[t.type]
        if tt == 'STRING' and CJK(t.string):
            try:
                val = ast.literal_eval(t.string)
            except Exception:
                val = t.string
            if isinstance(val, bytes):
                continue
            items.append({'type': 'STRING', 'raw': t.string, 'val': val, 'line': t.start[0]})
        elif tt == 'FSTRING_MIDDLE' and CJK(t.string):
            items.append({'type': 'FSTRING_MIDDLE', 'raw': t.string, 'val': t.string, 'line': t.start[0]})
    # unique by (type,val)
    seen = {}
    out = []
    for it in items:
        key = (it['type'], it['val'])
        if key not in seen:
            seen[key] = True
            out.append({'idx': len(out), 'type': it['type'], 'val': it['val'], 'raw': it['raw'], 'line': it['line']})
    return out, src

if __name__ == '__main__':
    path = sys.argv[1]
    out_path = sys.argv[2]
    items, src = extract(path)
    with open(out_path, 'w', encoding='utf-8') as f:
        json.dump(items, f, ensure_ascii=False, indent=0)
    print('unique:', len(items), 'chars:', sum(len(i['val']) for i in items))
