FROM node:22-alpine
WORKDIR /app
COPY engine.mjs server.mjs package.json index.html ./
ENV PORT=8787
EXPOSE 8787
CMD ["node", "server.mjs"]
