import path from "path";
import { config } from "../config/config";

/**
 * 前端构建产物目录（WEB_DIST；没配置就是仓库里的 apps/web/dist）：main.ts 从这里托管静态站点，
 * 其中 downloads/ 子目录就是 /downloads/ 提供下载的 App 安装包（Docker 部署时在这里挂数据卷）。
 * 托管静态文件（main.ts）和「最新安装包」接口（system/app-latest.ts）必须指向同一个目录，
 * 否则接口报出来的安装包和用户实际能下载到的对不上。
 * 路径相对于本文件解析：编译后的 dist/common/ 与源码的 src/common/ 到 apps/web 的层级相同。
 */
export const WEB_DIST_DIR = config.webDist || path.resolve(__dirname, "../../../web/dist");

/** /downloads/ 对应的磁盘目录：以这里实际存在的 dxg_v<版本>.apk 为准 */
export const WEB_DOWNLOADS_DIR = path.join(WEB_DIST_DIR, "downloads");
