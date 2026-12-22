import zipfile, hashlib, os

BASE = r'C:\Users\Administrator\WorkBuddy\抖音评论区自动回复'
SRC = os.path.join(BASE, 'skill-douyin-comment-reply')
OUT = os.path.join(BASE, 'skill-douyin-comment-reply.zip')

# 清理临时构建脚本
for t in ('build-skill.mjs', 'copy-extra.mjs'):
    p = os.path.join(BASE, t)
    if os.path.exists(p):
        os.remove(p)
        print('cleaned', t)

if os.path.exists(OUT):
    os.remove(OUT)

n = 0
with zipfile.ZipFile(OUT, 'w', zipfile.ZIP_DEFLATED) as z:
    for root, dirs, files in os.walk(SRC):
        dirs[:] = [d for d in dirs if d not in ('__pycache__', '.git')]
        for f in files:
            if f.endswith('.zip'):
                continue
            fp = os.path.join(root, f)
            arc = os.path.relpath(fp, os.path.dirname(SRC))
            z.write(fp, arc, compress_type=zipfile.ZIP_DEFLATED)
            n += 1

sha = hashlib.sha256()
with open(OUT, 'rb') as fh:
    for chunk in iter(lambda: fh.read(8192), b''):
        sha.update(chunk)

print('FILES:', n)
print('ZIP:', OUT)
print('SIZE:', os.path.getsize(OUT), 'bytes')
print('SHA256:', sha.hexdigest())
