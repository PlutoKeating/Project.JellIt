export default function ScenarioCard({ title, body }: { title: string; body: string }) {
  return <article className="qz-cell"><h3>{title}</h3><p translate="no">{body}</p></article>;
}
