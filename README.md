# 单机 HTTP 对象存储

用 TypeScript + Node.js（仅内置模块，零运行时依赖）实现的单机对象存储。业务数据持久化到指定本地目录，支持分块去重、断点续传、版本发布、按版本读取与崩溃安全的垃圾回收。

## 快速开始

```bash
npm install          # 安装 tsx / typescript（开发期依赖）
npm start            # 启动服务，默认 http://127.0.0.1:4080，数据目录 ./data
```

可用环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `OBJECT_STORE_DATA` | `./data` | 数据持久化目录 |
| `PORT` | `4080` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址 |
| `GC_SWEEP_DELAY_MS` | `0` | 故障注入：GC 首个新 pack 创建后延迟（毫秒），仅测试用 |

## 一条命令完成全部验证

```bash
npm run verify
```

约 45 秒内完成 40 项断言并输出可读结果（要求 80 秒内）。覆盖：断点续传与幂等重发、发布前不可见、字节级一致性、跨重启保留、空间预算、删除与慢下载 pin、并发发布/回收、GC 中途 SIGKILL 崩溃恢复。

其他脚本：

```bash
npm run fixture                 # 仅生成两版 16 MiB 镜像夹具
npm run fixture:requests        # 对已运行的服务跑一遍真实 HTTP 请求夹具
npm run crash -- <数据目录>      # 独立故障夹具：GC 中途 SIGKILL 后重启恢复
npm run check                   # TypeScript 类型检查
```

## 接口说明

所有请求/响应的 JSON 均为 UTF-8；对象字节流为 `application/octet-stream`。
对象名可含 `/`（如 `images/team-image`），单段不能为空、`.` 或 `..`。

### 1. 创建上传会话

```
POST /uploads
Content-Type: application/json

{ "object": "images/team-image", "size": 16777216, "sha256": "<64位hex，可选>" }
```

响应 `201`：

```json
{ "id": "<会话ID>", "object": "images/team-image", "size": 16777216,
  "sha256": null, "segmentSize": 65536, "createdAt": "..." }
```

### 2. 上传分段（支持断点续传）

```
PUT /uploads/:id/segment?offset=<字节偏移>
Content-Type: application/octet-stream
<body: 分段字节>
```

- 偏移必须按 `segmentSize`（64 KiB）对齐，除最后一段外长度须等于 64 KiB；
- 只接受紧接「已确认位置」的下一段；出现空洞时先 `GET /uploads/:id` 查询再续传；
- 相同字节重发幂等，响应 `"duplicated": true`，只计入一次；字节不同返回 `409`；
- 服务端先把段字节 `fsync` 落盘再 rename，**确认响应永远晚于持久化**，已确认字节跨重启保留。

响应：

```json
{ "confirmed": 65536, "size": 16777216, "duplicated": false }
```

### 3. 查询续传位置

```
GET /uploads/:id
```

```json
{ "confirmed": 8388608, "size": 16777216, "complete": false }
```

### 4. 发布（发布后才对读取可见）

```
POST /uploads/:id/publish
```

校验所有分段齐全且整体 SHA-256 匹配（若创建时提供），切分为 512 B 内容块写入 pack，
原子落盘版本清单。清单落盘前任何读取都返回 `404`。响应 `201` 返回版本清单。

### 5. 读取对象原始字节

```
GET /objects/:name?version=latest      # 最新发布且仍保留的版本
GET /objects/:name?version=2           # 指定保留版本的完整原始字节
```

响应头含 `x-version` 与 `x-content-sha256`，响应体为完整原始字节。
版本不存在或已删除返回 `404`。

### 6. 删除指定版本

```
DELETE /objects/:name/versions/:v
```

删除版本清单与块顺序。新读取立刻 `404`；删除前已开始的下载因块 pin 仍能完整读完。
不存在的版本返回 `404`。

### 7. 触发垃圾回收

```
POST /gc
```

mark-sweep 两阶段紧凑重写 pack，回收无任何存活版本引用、且未被进行中下载 pin 的块。
返回扫描/回收块数与字节数、回收前后 pack 数。

### 8. 列出对象

```
GET /objects          # { "objects": [ { "object": "...", "versions": [1,2] } ] }
GET /                  # 健康检查与接口索引
```

### curl 速览

```bash
curl -s localhost:4080/objects
curl -s -XPOST localhost:4080/gc
curl -s -OJ "localhost:4080/objects/images/team-image?version=latest"
```

## 数据布局（数据目录内）

```
data/
├── uploads/<会话ID>/        # 未完成上传：meta.json + seg-NNNNNNNNNN（64KiB 段）
├── packs/<id>.pack          # 不可变内容块顺序追加的打包文件（目标 8 MiB/个）
├── index/<id>.pack.pidx     # 紧凑二进制索引：内容ID(12B) + 偏移(u32) + 长度(u32)
├── objects/<编码对象名>/
│   ├── vN.json              # 版本清单（元数据 + 整体 SHA-256）
│   └── vN.order             # 块顺序（12B/块，按对象字节序）
└── gc-state.json            # GC 运行标记（正常结束即删除）
```

### 关键设计

- **存储块 512 B、上传段 64 KiB 解耦**：存储小块保证细粒度去重；上传大段把 fsync 次数
  从 3.2 万降到 256，续传确认位置由连续段序号派生，无需额外状态文件。
- **内容寻址 + pack 打包**：块 ID 取 SHA-256 前 12 字节；相同块只存一份。块顺序追加进
  8 MiB pack，避免数万小文件的开销；二进制索引记录 `块ID → pack+偏移`。
- **发布原子性**：pack 数据与索引先 `fsync` 落盘，再原子写清单；清单是可见性的唯一开关。
- **删除与下载 pin**：读取在 GC/发布互斥锁内完成「读清单 + pin 全部块」，流式读取在锁外；
  GC 跳过被 pin 的块，因此慢下载期间可并发发布新版本、回收其他对象。
- **崩溃安全 GC（两阶段）**：先把存活块紧凑写入全新 `gc-` pack 并完整落盘索引（旧 pack
  原封不动），再切换内存索引并删除旧 pack。中途被 SIGKILL：未删除版本依旧可读，孤儿 pack
  在启动时按索引清理，再次 `POST /gc` 即可完成回收。

## 空间预算（16 MiB 镜像，实测）

| 场景 | 数据目录总长度 | 占单版比例 | 预算 |
| --- | --- | --- | --- |
| 仅保留一版 | 17.00 MiB | 1.063x | ≤ 1.15x ✓ |
| 两版并存 | 26.73 MiB | 1.670x | ≤ 1.7x ✓ |
| 回收后只剩一版 | 17.00 MiB | 1.063x | ≤ 1.15x ✓ |

夹具的第二版前 8 MiB 为全新伪随机字节、后 8 MiB 每个 4 KiB 页改动 1 字节，
两版共有 14336 个相同的 512 B 块被去重。

## 目录结构

```
src/            服务端：config / hashing / fsutil / index-codec / store / server
scripts/        夹具与验证：generate-fixture、verify、crash-fixture、request-fixture、lib/
```
