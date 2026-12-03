import type { ReactNode } from 'react';

export default function Section({ title, children, titleAs: Heading = 'h2' }: {
  title: string; children?: ReactNode; titleAs?: 'h1' | 'h2';
}) {
  return <section className="qz-section"><div className="qz-container">
    <div className="qz-section-head"><Heading className={Heading === 'h1' ? 'site-page-title' : 'qz-title'}>{title}</Heading></div>
    {children}
  </div></section>;
}
