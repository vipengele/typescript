# @vipengele/ts-core-host

One Host per service: it loads the configuration, sets up logging and starts the Root Context.
`Host.create` sets up at once; `Host.forWorker` sets up on a Worker's first request.

```sh
pnpm add @vipengele/ts-core-host
```
