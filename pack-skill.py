import zipfile, hashlib, os, sys

BASE = r'C:\Users\Administrator\WorkBuddy\抖音评论区自动回复'
SRC = os.path.join(BASE, 'skill-douyin-comment-reply')
CANON = os.path.join(BASE, 'skill-douyin-comment-reply.zip')
DATED = os.path.join(BASE, 'skill-douyin-comment-reply-20261012.zip')

EXCLUDE_DIRS = {'__pycache__', '.git', 'node_modules', '.playwright', 'data', 'comments-output'}

# 优先覆盖规范名；若被沙箱锁住则改用日期名（新文件不受拦截）
OUT = CANON
if os.path.exists(CANON):
    try:
        os.remove(CANON)
    except Exception as e:
        print('[warn] 无法覆盖旧包(%s)，改用新文件名' % type(e).__name__)
        OUT = DATED

n = 0
files = []
with zipfile.ZipFile(OUT, 'w', zipfile.ZIP_DEFLATED) as z:
    for root, dirs, fs in os.walk(SRC):
        dirs[:] = [d for d in dirs if d not in EXCLUDE_DIRS]
        for f in sorted(fs):
            if f.endswith('.zip'):
                continue
            fp = os.path.join(root, f)
            arc = os.path.relpath(fp, os.path.dirname(SRC)).replace('\\', '/')
            z.write(fp, arc, compress_type=zipfile.ZIP_DEFLATED)
            files.append(arc)
            n += 1

sha = hashlib.sha256()
with open(OUT, 'rb') as fh:
    for chunk in iter(lambda: fh.read(8192), b''):
        sha.update(chunk)

print('FILES:', n)
print('ZIP  :', OUT)
print('SIZE :', os.path.getsize(OUT), 'bytes')
print('SHA256:', sha.hexdigest())
print('--- 内容清单 ---')
for a in sorted(files):
    print('  ', a)

# 校验：解压后必须能读回，且顶层目录唯一
with zipfile.ZipFile(OUT) as z:
    bad = z.testzip()
    tops = sorted({a.split('/')[0] for a in z.namelist()})
print('完整性校验:', 'OK' if bad is None else 'BAD@' + str(bad))
print('顶层目录  :', tops)
