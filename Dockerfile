FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY tsconfig.json ./
COPY src ./src
COPY public ./public
ENV PORT=3000 NODE_ENV=production
EXPOSE 3000
USER node
CMD ["npx", "tsx", "src/server.ts"]
