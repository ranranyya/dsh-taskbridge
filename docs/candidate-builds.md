# 2.0 本地候选包

`npm run pack:candidate` 从指定 Git 提交构建。执行前请确认本地提交可信，打包过程中会在独立临时目录运行其构建脚本和测试。未提交的文件不会进入安装包。需安装 Node.js 24、npm、Git 和 tar。

## 新建快照

在包含本脚本的开发分支运行，输出路径指向源码仓之外的快照根目录。下例使用示例版本号，实际构建时选择下一可用编号。

```powershell
npm run pack:candidate -- --version 2.0.0-test5 --ref HEAD --out ../snapshots --full
```

- 省略 `--ref` 会使用 HEAD。若从其他工作目录调用，`--repo` 指定 Git 仓库，`--out` 和 `--verify` 相对当前进程目录解析。
- `--version` 只接收带编号的 `test` 或 `preview` 预发布版本。开发分支保留正式版基础版本号。
- 通过 `git archive` 导出提交，按锁文件执行 `npm ci --ignore-scripts`，检查客户端和宿主生成物，再在临时目录切换版本并重新生成宿主集成。默认执行包相关测试。`--full` 在切换版本前执行 `npm test`。缓存齐全时可加 `--offline`。
- `npm pack --json` 后核对名称、版本、长度、SHA-512 和文件清单。归档目录按北京时间命名，包含安装包、同名 `.sha256` 与 `build.json`，其中记录源码提交、基础版本、工具版本和检查范围。已有同名目录会保留，构建会报错。
- 打包不会签收任务、安装插件、发布、创建 Git 标签或将临时哈希写入安装器。归档成功也不表示已完成[三宿主真机验收](./ACCEPTANCE.md)。

## 复现已交付包

可从当前开发分支运行脚本并指定历史源码提交。`--verify` 只比对重建结果，不生成新快照。以归档的 test3 为例，使用实际构建该包的提交。

```powershell
# 在仓外选用新的临时目录，避免覆盖已有归档。
$dest = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString()))
git archive --format=tar --output="$($dest.FullName)/history.tar" archive-2.0.0-test2-test3-20261213 -- snapshots/test-2.0.0-test3-20261213-092914
tar -xf "$($dest.FullName)/history.tar" -C $dest.FullName
npm run pack:candidate -- --version 2.0.0-test3 --ref d0d04c9 --verify "$($dest.FullName)/snapshots/test-2.0.0-test3-20261213-092914/dsh-taskbridge-2.0.0-test3.tgz"
```

SHA-256 不一致时，先核实源码提交、锁文件和 Node.js、npm 的版本，保留原包。复现模式检查构建产物和包内容。需要复测时另加 `--full`。

## 归档责任

日常候选包和原始验证记录保存在独立维护目录。历史 test2、test3 是明确要求入仓的里程碑，固定归档提交 `e6d0bfa` 的 `snapshots/` 和 `docs/releases/` 分别保存归档包与可移植报告。后续新增 Git 里程碑需明确指定，保留测试包的默认忽略规则和 npm 允许清单。

同一版本若有多次构建，使用完整快照目录、提交和 SHA-256 区分。交接报告标明当前采用的构建与被替代的构建。正式版另按发布流程维护安装器所有权、发布索引及校验文件。

历史包、校验文件和归档报告按固定提交校验。后续分支可以不含二进制副本，普通源码测试也不依赖归档标签或本地维护目录。上例需要持有该本地标签及打包提交的仓库。仅在外层维护仓切换记录，正式发布另走发布流程。
