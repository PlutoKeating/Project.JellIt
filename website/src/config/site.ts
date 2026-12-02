// 对外站点地址的唯一来源：仓库根 site.json。当前线上主机是 jnify；
// 切流目标是 jellit，步骤见 docs/devops/cutover.md。
import site from '../../../site.json';

export const PUBLIC_SITE_URL = site.publicSiteUrl;
export const TARGET_SITE_URL = site.targetSiteUrl;
