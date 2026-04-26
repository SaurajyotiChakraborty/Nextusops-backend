import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'fs-extra';
import * as path from 'path';

export type Framework =
  | 'NEXTJS'
  | 'REACT'
  | 'VUE'
  | 'PHP'
  | 'STATIC'
  | 'NODE'
  | 'OTHER';

@Injectable()
export class DockerfileGeneratorService {
  private readonly logger = new Logger(DockerfileGeneratorService.name);

  /**
   * Detect framework from package.json
   */
  async detectFramework(projectPath: string): Promise<Framework> {
    try {
      const packageJsonPath = path.join(projectPath, 'package.json');
      if (await fs.pathExists(packageJsonPath)) {
        const packageJson = await fs.readJson(packageJsonPath);
        const deps = {
          ...packageJson.dependencies,
          ...packageJson.devDependencies,
        };

        if (deps['next']) return 'NEXTJS';
        if (deps['react'] && deps['vite']) return 'REACT';
        if (deps['vue']) return 'VUE';
        if (deps['express'] || deps['fastify'] || deps['@nestjs/core'])
          return 'NODE';
      }

      // Check for index.html (static site)
      if (await fs.pathExists(path.join(projectPath, 'index.html'))) {
        return 'STATIC';
      }

      // Check for PHP
      if (
        (await fs.pathExists(path.join(projectPath, 'index.php'))) ||
        (await fs.pathExists(path.join(projectPath, 'composer.json')))
      ) {
        return 'PHP';
      }

      // Fallback: if the repo has ANY files, treat it as a static site
      return 'STATIC';
    } catch (error) {
      this.logger.warn(`Failed to detect framework: ${error.message}`);
      return 'STATIC';
    }
  }

  /**
   * Generate Dockerfile based on framework
   */
  async generateDockerfile(
    projectPath: string,
    frameworkHint?: Framework,
  ): Promise<void> {
    const dockerfilePath = path.join(projectPath, 'Dockerfile');

    // Don't overwrite existing Dockerfile
    if (await fs.pathExists(dockerfilePath)) {
      this.logger.log('Dockerfile already exists, skipping generation');
      return;
    }

    // ALWAYS auto-detect from the actual repo contents.
    const detectedFramework = await this.detectFramework(projectPath);

    // Only use the DB hint if auto-detection found a generic static site
    // AND the hint requires package.json AND a package.json actually exists.
    let finalFramework = detectedFramework;
    if (
      frameworkHint &&
      detectedFramework === 'STATIC' &&
      ['NEXTJS', 'REACT', 'VUE', 'NODE'].includes(frameworkHint.toUpperCase())
    ) {
      const hasPackageJson = await fs.pathExists(
        path.join(projectPath, 'package.json'),
      );
      if (hasPackageJson) {
        finalFramework = frameworkHint;
      } else {
        this.logger.warn(
          `DB says framework=${frameworkHint} but repo has no package.json — falling back to STATIC`,
        );
      }
    }

    const dockerfile = this.getDockerfileTemplate(finalFramework);
    await fs.writeFile(dockerfilePath, dockerfile);

    // For nginx-based frameworks, write a proper nginx.conf file
    // This avoids all shell escaping issues with RUN echo
    const nginxConf = this.getNginxConf(finalFramework);
    if (nginxConf) {
      await fs.writeFile(path.join(projectPath, 'nginx.conf'), nginxConf);
      this.logger.log('Generated nginx.conf');
    }

    this.logger.log(`Generated Dockerfile for ${finalFramework} (hint was: ${frameworkHint || 'none'}, detected: ${detectedFramework})`);
  }

  /**
   * Get Dockerfile template for framework
   */
  private getDockerfileTemplate(framework: Framework): string {
    const normalizedFramework = framework.toUpperCase() as Framework;
    switch (normalizedFramework) {
      case 'NEXTJS':
        return [
          'FROM node:22-alpine AS base',
          '',
          '# Install dependencies only when needed',
          'FROM base AS deps',
          'RUN apk add --no-cache libc6-compat',
          'WORKDIR /app',
          '',
          'COPY package.json package-lock.json* ./',
          'RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi',
          '',
          '# Rebuild the source code only when needed',
          'FROM base AS builder',
          'WORKDIR /app',
          'COPY --from=deps /app/node_modules ./node_modules',
          'COPY . .',
          '',
          'RUN npm run build',
          '',
          '# Production image, copy all the files and run next',
          'FROM base AS runner',
          'WORKDIR /app',
          '',
          'ENV NODE_ENV production',
          '',
          'RUN addgroup --system --gid 1001 nodejs',
          'RUN adduser --system --uid 1001 nextjs',
          '',
          'COPY --from=builder /app/public ./public',
          'COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./',
          'COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static',
          '',
          'USER nextjs',
          '',
          'EXPOSE 3000',
          '',
          'ENV PORT 3000',
          '',
          'CMD ["node", "server.js"]',
          '',
        ].join('\n');

      case 'REACT':
        return [
          'FROM node:18-alpine AS build',
          '',
          'WORKDIR /app',
          '',
          'COPY package.json package-lock.json* ./',
          'RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi',
          '',
          'COPY . .',
          'RUN npm run build',
          '',
          '# Production stage',
          'FROM nginx:alpine',
          '',
          'COPY --from=build /app/dist /usr/share/nginx/html',
          'COPY nginx.conf /etc/nginx/conf.d/default.conf',
          '',
          'EXPOSE 3000',
          '',
          'CMD ["nginx", "-g", "daemon off;"]',
          '',
        ].join('\n');

      case 'VUE':
        return [
          'FROM node:18-alpine AS build',
          '',
          'WORKDIR /app',
          '',
          'COPY package.json package-lock.json* ./',
          'RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi',
          '',
          'COPY . .',
          'RUN npm run build',
          '',
          '# Production stage',
          'FROM nginx:alpine',
          '',
          'COPY --from=build /app/dist /usr/share/nginx/html',
          'COPY nginx.conf /etc/nginx/conf.d/default.conf',
          '',
          'EXPOSE 3000',
          '',
          'CMD ["nginx", "-g", "daemon off;"]',
          '',
        ].join('\n');

      case 'NODE':
        return [
          'FROM node:18-alpine',
          '',
          'WORKDIR /app',
          '',
          'COPY package.json package-lock.json* ./',
          'RUN if [ -f package-lock.json ]; then npm ci --only=production; else npm install --only=production; fi',
          '',
          'COPY . .',
          '',
          'EXPOSE 3000',
          '',
          'CMD ["npm", "start"]',
          '',
        ].join('\n');

      case 'STATIC':
        return [
          'FROM nginx:alpine',
          '',
          'COPY . /usr/share/nginx/html',
          'COPY nginx.conf /etc/nginx/conf.d/default.conf',
          '',
          '# Fix permissions so nginx can read all files',
          'RUN chmod -R 755 /usr/share/nginx/html',
          '',
          'EXPOSE 3000',
          '',
          'CMD ["nginx", "-g", "daemon off;"]',
          '',
        ].join('\n');

      case 'PHP':
        return [
          'FROM php:8.3-apache',
          '',
          'WORKDIR /var/www/html',
          '',
          '# Install MySQL and common PHP extensions',
          'RUN docker-php-ext-install mysqli pdo pdo_mysql',
          'RUN a2enmod rewrite',
          '',
          '# Listen on 3000 to match the platform port binding.',
          "RUN sed -i 's/^Listen 80$/Listen 3000/' /etc/apache2/ports.conf \\",
          "  && sed -i 's/<VirtualHost \\*:80>/<VirtualHost *:3000>/' /etc/apache2/sites-available/000-default.conf",
          '',
          'COPY . /var/www/html',
          '',
          '# Set proper permissions',
          'RUN chown -R www-data:www-data /var/www/html',
          '',
          'EXPOSE 3000',
          '',
          'CMD ["apache2-foreground"]',
          '',
        ].join('\n');

      default:
        // Fallback: serve all files as a static site
        return [
          'FROM nginx:alpine',
          '',
          'COPY . /usr/share/nginx/html',
          'COPY nginx.conf /etc/nginx/conf.d/default.conf',
          '',
          '# Fix permissions so nginx can read all files',
          'RUN chmod -R 755 /usr/share/nginx/html',
          '',
          'EXPOSE 3000',
          '',
          'CMD ["nginx", "-g", "daemon off;"]',
          '',
        ].join('\n');
    }
  }

  /**
   * Get the nginx.conf content for a given framework.
   * Written as a separate file to avoid shell escaping nightmares.
   * Returns null for frameworks that don't use nginx.
   */
  private getNginxConf(framework: Framework): string | null {
    const normalizedFramework = framework.toUpperCase() as Framework;
    switch (normalizedFramework) {
      case 'REACT':
      case 'VUE':
        // SPA: fallback all routes to index.html
        return [
          'server {',
          '    listen 3000;',
          '    root /usr/share/nginx/html;',
          '    index index.html;',
          '',
          '    location / {',
          '        try_files $uri $uri/ /index.html;',
          '    }',
          '}',
          '',
        ].join('\n');

      case 'STATIC':
        // Static site: serve files directly with directory listing fallback
        return [
          'server {',
          '    listen 3000;',
          '    root /usr/share/nginx/html;',
          '    index index.html index.htm;',
          '    autoindex on;',
          '',
          '    location / {',
          '        try_files $uri $uri/ $uri.html =404;',
          '    }',
          '}',
          '',
        ].join('\n');

      case 'NEXTJS':
      case 'NODE':
      case 'PHP':
        return null; // These don't use nginx

      default:
        // Fallback for OTHER etc.
        return [
          'server {',
          '    listen 3000;',
          '    root /usr/share/nginx/html;',
          '    index index.html index.htm;',
          '    autoindex on;',
          '',
          '    location / {',
          '        try_files $uri $uri/ $uri.html =404;',
          '    }',
          '}',
          '',
        ].join('\n');
    }
  }
}
