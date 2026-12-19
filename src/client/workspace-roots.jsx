import { useState } from 'react';

// Only an explicit operator action reads the workspace registry.
export function WorkspaceRoots({ store }) {
  const [roots, setRoots] = useState(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  if (!store?.previewWorkspaceRoots || !store?.changeWorkspaceRoot) return null;

  async function run(root) {
    if (busy) return;
    setBusy(true);
    setNotice('');
    try {
      if (root) {
        const result = await store.changeWorkspaceRoot(root.key, root.action);
        setRoots(null);
        setNotice(result.message);
      } else {
        setRoots((await store.previewWorkspaceRoots()).roots);
      }
    } catch (error) {
      setRoots(null);
      setNotice((error?.message || '工作区操作失败。') + ' 请重新预览核对。');
    } finally {
      setBusy(false);
    }
  }

  return <div data-dshdg-workspace-roots="">
    <div className="dshdg-row">
      <button type="button" disabled={busy} aria-expanded={!!roots}
        onClick={() => roots ? setRoots(null) : void run(null)}>
        {busy ? '正在核验…' : roots ? '关闭收纳预览' : '预览可收纳工作区'}
      </button>
      <span className="dshdg-hint" role="status">{notice || '按任务查看请选「按仓库」。侧栏收纳使用 DSH 原生工作区树。'}</span>
    </div>
    {roots && <div className="dshdg-card">
      <strong>原生侧栏收纳</strong>
      <p>登记后，在 DSH 侧栏选择「视图选项 → 按工作区树」。同一根目录下的槽位可一起折叠。不会搬移文件或新建会话。</p>
      <p><strong>父行的「＋」可在整个槽位根启动普通会话。</strong>目录可能含其他项目、store.git、元数据和并入备份。请只在具体子工作区中工作。不需要这个入口时直接关闭预览。</p>
      {!roots.length && <p>尚未找到已使用的隔离槽位根。</p>}
      {roots.map(root => <section key={root.path} style={{ overflowWrap: 'anywhere' }}>
        <strong>{root.title} {root.registered ? '（已登记）' : ''}</strong>
        <div><code>{root.path}</code></div>
        {root.stores != null && <small>{root.stores} 个仓库存储 · {root.children.length} 个子工作区</small>}
        <ul>{root.children.map((child, i) => <li key={i}>{child.title} · {child.sessions ?? '未知'} 个会话 <code>{child.path}</code></li>)}</ul>
        {root.reason ? <p>{root.reason}</p> :
          <button type="button" disabled={busy} onClick={() => void run(root)}>
            {root.action === 'remove' ? '确认仅撤销父登记' : '了解目录范围，确认登记'}
          </button>}
      </section>)}
    </div>}
  </div>;
}
