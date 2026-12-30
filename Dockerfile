FROM mcr.microsoft.com/playwright:v1.65.2-noble
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY . .
CMD ["node", "d.js"]
