import Section from '../components/Section';
import { useLang } from '../i18n';

export default function Terms() {
  const { lang } = useLang();
  const zh = lang === 'zh';
  return <Section title={zh ? '条款与条件' : 'Terms & Conditions'} titleAs="h1">
    <div className="site-reading-copy space-y-4">
      <h2>{zh ? '软件许可' : 'Software license'}</h2>
      <p>{zh ? 'JellIt 源码采用 GNU Affero 通用公共许可证第 3 版（AGPL-3.0）。复制、修改或分发软件时，请参阅项目许可证原文。' : 'JellIt source code is licensed under the GNU Affero General Public License, version 3 (AGPL-3.0). Refer to the project license for the conditions for copying, modifying or distributing the software.'}</p>
      <p>{zh ? '如果你修改了程序，并让用户通过网络与修改版交互，第 13 节要求向这些用户提供免费获取对应源码的途径。' : 'If you modify the program and users interact with your version over a network, section 13 requires you to offer those users access to its corresponding source at no charge.'}</p>
      <a className="qz-link-arrow" href="https://github.com/PlutoKeating/Project.JellIt/blob/8103d0a2872b4edf8742ab2ab40ae13d927813dc/LICENSE">{zh ? '阅读英文许可原文' : 'Read the original license'} →</a>
    </div>
  </Section>;
}
