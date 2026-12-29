---
about: "Node's HTTP server closes a connection after an answer through socket.destroySoon, which the Fastify adapter holds back while an unread request body is discarded"
saw:
  - source/core/packages/httpserver/src/fastify/to-fastify.ts
---
Closing with upload bytes still arriving resets the connection and the client loses the answer
(`discardBeforeClose` in `source/core/packages/httpserver/src/fastify/to-fastify.ts`). Predicting from
`shouldKeepAlive` or the `Connection` header misses HTTP/1.0 and a closing instance. The socket of
`app.inject` has no `destroySoon`.
