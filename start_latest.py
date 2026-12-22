import urllib.request, os, time, json

for k in ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']:
    os.environ[k] = ''
os.environ['NO_PROXY'] = '127.0.0.1,localhost'
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
urllib.request.install_opener(opener)
base = 'http://127.0.0.1:8799'

# 1. 等待面板就绪
ready = False
for i in range(25):
    try:
        r = urllib.request.urlopen(base + '/api/ping', timeout=3)
        if r.status == 200:
            print(f'server ready ({i*1.5:.1f}s)')
            ready = True
            break
    except Exception:
        pass
    time.sleep(1.5)
if not ready:
    print('server NOT ready, abort')
    raise SystemExit(1)

# 2. 启动「仅最新视频」自动回复
payload = {
    "replyText": "来了~可以看看我的主页简介来领取",
    "interval": 10,
    "limit": 500,
    "dryRun": False,
    "headless": False,
    "latestOnly": True,
}
data = json.dumps(payload).encode('utf-8')
req = urllib.request.Request(base + '/api/auto-reply', data=data,
                             headers={'Content-Type': 'application/json'}, method='POST')
try:
    r = urllib.request.urlopen(req, timeout=10)
    print('START ->', r.status, r.read().decode()[:400])
except urllib.error.HTTPError as e:
    print('START HTTP', e.code, e.read().decode()[:400])
except Exception as e:
    print('START ERR', str(e)[:300])

time.sleep(2)
# 3. 回查任务
try:
    r2 = urllib.request.urlopen(base + '/api/tasks', timeout=5)
    print('TASKS', r2.read().decode()[:900])
except Exception as e:
    print('TASKS ERR', str(e)[:200])
