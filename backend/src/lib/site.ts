// 对外站点地址的唯一来源。当前线上主机是 jnify；切流目标是 jellit。
// 切流时只改仓库根 site.json 的 publicSiteUrl，并同步 Flutter 的 AppConfig
// （移动端无法直接读仓库 JSON）；步骤见 docs/devops/cutover.md。
import site from '../../../site.json';

export const PUBLIC_SITE_URL = site.publicSiteUrl;
export const TARGET_SITE_URL = site.targetSiteUrl;
