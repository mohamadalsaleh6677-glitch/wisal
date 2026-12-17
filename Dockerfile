FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
RUN npm install --omit=dev
COPY src ./src
COPY public ./public
COPY scripts ./scripts
RUN mkdir -p uploads
EXPOSE 3000
CMD ["node","src/server.js"]
