# Vacantastic — shared base image for the app, reverb, and scheduler services.
#
# The runtime code (including vendor/) is bind-mounted from the host by
# docker-compose.yml; the composer install below only provides a working
# fallback vendor tree inside the image itself.
FROM composer:2 AS composer

# FrankenPHP serves HTTP for the app service (Caddy + embedded PHP, classic
# mode, no worker state). The image also ships the regular php CLI, which the
# reverb and scheduler services use.
FROM dunglas/frankenphp:php8.5-alpine

COPY --from=composer:2 /usr/bin/composer /usr/bin/composer
# pcntl: Reverb's server command subscribes to process signals (SIGINT/SIGTERM).
RUN install-php-extensions pcntl && php -m | grep -q pcntl

WORKDIR /var/www/app

COPY . .

# Create the SQLite database file before composer install: the post-autoload-dump
# script boots the app, whose provider touches the database (WAL pragma).
RUN touch database/database.sqlite

RUN composer install --no-dev --optimize-autoloader --no-interaction \
    && composer clear-cache
