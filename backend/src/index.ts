import { makeApp } from './app';

export { UserHub } from './do/user-hub';

export default makeApp(process.env as unknown as Parameters<typeof makeApp>[0]);
