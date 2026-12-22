$ErrorActionPreference = 'Stop'
$entry = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $PSScriptRoot '项目入口.json') | ConvertFrom-Json
if ($entry.schemaVersion -ne 1 -or !$entry.projectId -or !$entry.name) { throw '项目入口无效' }
foreach ($key in 'rules','currentTask','knowledgeIndex') {
    $target = $entry.$key
    if (!$target -or !(Test-Path -LiteralPath (Join-Path $PSScriptRoot $target) -PathType Leaf)) {
        throw "项目入口缺少有效引用 $key"
    }
}
$docs = @(Get-ChildItem -LiteralPath $PSScriptRoot -File -Filter '*.md')
$docs += Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot '知识库') -Recurse -File -Filter '*.md'
foreach ($doc in $docs) {
    $content = Get-Content -Raw -Encoding UTF8 -LiteralPath $doc.FullName
    foreach ($match in [regex]::Matches($content, '\]\(([^)]+)\)')) {
        $link = $match.Groups[1].Value.Trim('<','>')
        if ($link -match '^([a-z]+:|#)') { continue }
        $target = ($link -split '#',2)[0]
        if ($target -and !(Test-Path -LiteralPath (Join-Path $doc.DirectoryName $target))) {
            throw "链接失效 $($doc.Name) -> $target"
        }
    }
}
Write-Host "入口及 $($docs.Count) 份文档的本地链接通过"
