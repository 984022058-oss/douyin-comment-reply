import urllib.request, json, os

for k in ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']:
    os.environ[k] = ''
os.environ['NO_PROXY'] = '127.0.0.1,localhost'
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
urllib.request.install_opener(opener)

payload = {
    "replyText": "来了~可以看看我的主页简介来领取",
    "interval": 10,
    "limit": 500,
    "dryRun": False,
    "headless": False,
}
data = json.dumps(payload).encode('utf-8')
req = urllib.request.Request(
    'http://127.0.0.1:8799/api/auto-reply',
    data=data,
    headers={'Content-Type': 'application/json'},
    method='POST',
)
try:
    r = urllib.request.urlopen(req, timeout=10)
    print('START OK', r.status, '|', r.read().decode()[:500])
except urllib.error.HTTPError as e:
    print('HTTP ERR', e.code, '|', e.read().decode()[:500])
except Exception as e:
    print('ERR', str(e)[:300])

print('--- 回查任务状态 ---')
try:
    r2 = urllib.request.urlopen('http://127.0.0.1:8799/api/tasks', timeout=5)
    print('TASKS', r2.read().decode()[:900])
except Exception as e:
    print('TASKS ERR', str(e)[:200])
