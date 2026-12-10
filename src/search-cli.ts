import { terminalText } from './cli.ts'
import { createWebTools } from './web/tools.ts'

function usage(): void {
  console.log(`用法：
  npm run search -- "关键词" ["关键词2" ...]
  npm run search -- --json "关键词"
选项：
  --json   输出完整 JSON；默认输出标题、链接和摘要
每个关键词单独查询，最多返回三条不同来源。需要在 .env 中配置 TAVILY_API_KEY。`)
}

async function main(): Promise<void> {
  const queries: string[] = []
  let json = false
  for (const arg of process.argv.slice(2)) {
    if (arg === '--help' || arg === '-h') {
      usage()
      return
    }
    if (arg === '--json') json = true
    else if (arg.startsWith('--')) {
      console.error(`未知参数：${arg}`)
      usage()
      process.exitCode = 64
      return
    } else if (arg.trim()) queries.push(arg.trim())
  }
  if (!queries.length) {
    usage()
    process.exitCode = 64
    return
  }
  const apiKey = (process.env.TAVILY_API_KEY ?? '').trim()
  if (!apiKey) {
    console.error('缺少 TAVILY_API_KEY：请在 .env 中配置后重试')
    process.exitCode = 1
    return
  }
  const signal = AbortSignal.timeout(60_000)
  for (const query of queries) {
    const [search] = createWebTools({ apiKey })
    try {
      const output = JSON.parse(await search.execute({ query }, { signal })) as {
        query: string
        results: { title: string; url: string; snippet: string }[]
      }
      if (json) {
        console.log(JSON.stringify(output, null, 2))
        continue
      }
      console.log(`## ${terminalText(output.query)}`)
      if (!output.results.length) {
        console.log('（无结果）')
        continue
      }
      output.results.forEach((item, index) => {
        console.log(`${index + 1}. ${terminalText(item.title)}`)
        console.log(`   ${terminalText(item.url)}`)
        console.log(`   ${terminalText(item.snippet.replace(/\s+/g, ' ').slice(0, 300))}`)
      })
    } catch (error) {
      console.error(terminalText(`查询失败：${error instanceof Error ? error.message : String(error)}`))
      process.exitCode = 1
    }
  }
}

await main()
