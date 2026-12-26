import io, json, sys, tokenize, ast, py_compile

def main():
    path, items_path, trans_path = sys.argv[1], sys.argv[2], sys.argv[3]
    items = json.load(open(items_path, encoding='utf-8'))
    trans = json.load(open(trans_path, encoding='utf-8'))
    by_idx = {str(it['idx']): it for it in items}
    mapping = {}
    for k, v in trans.items():
        if k not in by_idx:
            raise SystemExit(f'translation idx {k} not in items')
        it = by_idx[k]
        mapping[(it['type'], it['val'])] = v
    src = open(path, encoding='utf-8').read()
    lines = src.splitlines(keepends=True)
    offsets = [0]
    for l in lines:
        offsets.append(offsets[-1] + len(l))
    def pos(p):
        return offsets[p[0] - 1] + p[1]
    edits = []
    hit_keys = set()
    for t in tokenize.generate_tokens(io.StringIO(src).readline):
        tt = tokenize.tok_name[t.type]
        if tt == 'STRING':
            try:
                val = ast.literal_eval(t.string)
            except Exception:
                continue
            if isinstance(val, bytes):
                continue
            key = ('STRING', val)
            if key in mapping:
                edits.append((pos(t.start), pos(t.end), json.dumps(mapping[key], ensure_ascii=False)))
                hit_keys.add(key)
        elif tt == 'FSTRING_MIDDLE':
            key = ('FSTRING_MIDDLE', t.string)
            if key in mapping:
                edits.append((pos(t.start), pos(t.end), mapping[key]))
                hit_keys.add(key)
    missing = set(mapping) - hit_keys
    edits.sort(reverse=True)
    out = src
    for s, e, rep in edits:
        out = out[:s] + rep + out[e:]
    try:
        compile(out, path, 'exec')
    except SyntaxError as ex:
        print('SYNTAX ERROR:', ex)
        raise SystemExit(1)
    open(path, 'w', encoding='utf-8', newline='').write(out)
    import re
    residual = [i + 1 for i, l in enumerate(out.splitlines()) if re.search(r'[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]', l)]
    print(path, 'replaced:', len(edits), 'mapping not found in source:', len(missing), 'residual CJK lines:', len(residual), residual[:10])

main()
