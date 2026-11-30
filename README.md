# 永续模拟 · PerpSim（移动永续合约模拟交易 PWA）

纯静态移动端永续合约模拟交易终端，可零成本托管在 **GitHub Pages**，直连 **Hyperliquid**、**OKX**、**Binance Futures** 真实永续合约公开行情与资金费率，无任何后端服务器依赖。

## 核心能力

- **三所实盘永续行情**：Hyperliquid（230+ 永续，1h 资金费）、OKX USDT-SWAP（500+ 永续，8h 资金费）、Binance USDT-M 永续（8h 资金费；如所在地区遇 HTTP 451，可在设置填入免费 Cloudflare Worker 代理）。
- **自定义本金 & 综合费率**：自由设置初始模拟金额（默认 `5,000U`，支持二段确认重置账本）；市价成交，将手续费 + 滑点合并为可配置单边综合费率（bps）。
- **以损定仓反算器**：输入止损价（支持 **点图选价** / 百分比 / 近10根极值）与单笔风险（`%净值` 或 `固定U`），自动反算精确开仓量、保证金、往返摩擦费及预估强平价；若强平早于止损自动红字预警。
- **实时撮合 + 离屏 1m 补算**：前台 WebSocket 实时推价撮合，锁屏/切后台重进自动拉取离屏窗口的 1m/5m/15m K 线与真实历史资金费率，按保守顺序（强平 → 止损/保本 → 止盈）完全幂等补算并弹出汇总横幅。
- **完整交易纪律闭环**：MA120 自动环境判定 + 开单逻辑标签、MA20/60 乖离档位、锁定初始 `rStop` 实时计算 `R / maxR`、浮盈 `≥ +1.5R` 绿光呼吸 **🛡 一键推保本**（支持覆盖往返手续费真保本或精确均价保本）、浮盈/现金加仓、分批平仓、多维复盘归因（按逻辑标签/交易所/品种）、JSON 备份恢复与 CSV 导出。

## 部署到 GitHub Pages（免费）

```bash
# 1. 同步纯静态产物到独立发布目录 ~/perpsim
bash apps/perpsim-mobile/tools/publish_perpsim.sh

# 2. 推送到你的 GitHub 公开仓库 perpsim
cd ~/perpsim
git init && git branch -M main
git add -A
git commit -m "Deploy PerpSim mobile PWA"
git remote add origin https://github.com/<你的用户名>/perpsim.git
git push -u origin main
```

随后在 GitHub 仓库 `Settings → Pages` 中启用 `Deploy from a branch` (`main` / `/ (root)`)。  
在 iPhone 上用 **Safari** 打开 `https://<你的用户名>.github.io/perpsim/` → 分享 → **添加到主屏幕** 即可作为原生感独立 App 使用。

## 可选：为 Binance 配置免费 Cloudflare Worker 代理

若当前网络直连 `fapi.binance.com` 返回 `HTTP 451`（地区限制），可将 [cf-proxy-worker.js](tools/cf-proxy-worker.js) 粘贴部署到免费 Cloudflare Worker，然后把生成的 `https://xxx.workers.dev` 填入 App 内 **复盘 → 设置 → 可选 CORS 代理地址** 保存即可。
