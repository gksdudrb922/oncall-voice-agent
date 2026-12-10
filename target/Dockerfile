FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
COPY src ./src
COPY releases ./releases
USER node
EXPOSE 8090
CMD ["node", "src/main.js"]
