# 第三方版权与许可声明 / Third-Party Notices

> 本项目基于 a-small-OIer、Sakument_tree 的 Predicting-the-Luogu-Grading-Curve（MIT License，Copyright (c) 2026 a-small-OIer）修改，并保留了原项目的版权与许可声明。原脚本文件内的作者标识写作 `a_small_OIer`，与 LICENSE 中的 `a-small-OIer` 为同一作者的不同写法；版权声明以 LICENSE 的写法为准。

本仓库的代码以 MIT 许可证发布（见 [LICENSE](LICENSE)）。本文件列出开发过程中参考或借鉴的第三方项目、公式与思路，以及相应的版权/许可信息。若你计划再分发或修改本项目，请同时保留本文件与相关许可声明。

## 1. Predicting-the-Luogu-Grading-Curve（原始用户脚本）

- 项目：<https://github.com/Luogu-Plugins/Predicting-the-Luogu-Grading-Curve>
- 作者：a-small-OIer、Sakument_tree
- 许可：MIT License，Copyright (c) 2026 a-small-OIer
- 说明：本项目基于该项目的用户脚本修改；当前实现已重写为本地计算与自包含 SVG，但原项目的版权与许可声明仍予保留。

## 2. luogu-archive（洛谷档案馆后端）

- 项目：<https://github.com/lga-team/luogu-archive>
- 作者/版权：Copyright (c) 2026 破晓
- 许可：MIT License
- 说明：本项目的等级分预测公式实现（APerf、排名反解 Perf、RPerf 截断、低场次惩罚、指数加权、增量更新、零历史重建）参考了该项目的后端实现，并以 JavaScript 重新实现。

## 3. px_poxiao《洛谷等级分预测公式》

- 文章：<https://www.luogu.com.cn/article/2jhkapzm>
- 说明：公式与社区拟合结果来自该公开文章；文章本身未声明开源许可，本项目未复制其文字内容，仅使用公开的数学公式并作致谢。

## 4. XLG-等级分 / XE-Luogu（Trie2025）

- 项目：<https://github.com/Trie2025/HLG-GX>
- 作者：Trie2025
- 许可：GNU General Public License v3.0（GPL-3.0）
- 说明：本项目仅参考其“只预测本人、串行限速、本地缓存、自包含图表”的产品思路，**未复制其源代码**。由于 GPL-3.0 具有传染性，若后续需要复用其中的代码，整个衍生作品须改为 GPL-3.0 并遵守其条款；当前仓库不包含其代码。

---

## MIT License

The following MIT license text applies to the third-party MIT projects listed above. Copyright notices for each project are stated in its respective section.

MIT License

Copyright (c) 2026 a-small-OIer  
Copyright (c) 2026 破晓

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.