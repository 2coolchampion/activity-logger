import { RegisteredApp, type AppProps } from './registry';

export default function MiniAppHost(props: AppProps) {
  return <div className="mini-host" data-mini-app="tool">
    <details open>
      <summary>Checklist</summary>
      <RegisteredApp {...props} traits={['checklist']} />
    </details>
    <details>
      <summary>Outline</summary>
      <RegisteredApp {...props} traits={['outline']} />
    </details>
  </div>;
}
