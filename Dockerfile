# Production container for Render / Railway / Fly.io
# PHP 8.3 + Apache + pdo_pgsql + mod_rewrite serving /var/www/html/public

FROM php:8.3-apache

# Install PostgreSQL client headers and compile pdo_pgsql + pgsql extensions
RUN apt-get update \
    && apt-get install -y --no-install-recommends libpq-dev \
    && docker-php-ext-install pdo_pgsql pgsql \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

# Enable Apache mod_rewrite and mod_headers
RUN a2enmod rewrite headers

# Point Apache DocumentRoot strictly to public/ (keeping src/, database/, scripts/ outside web root)
ENV APACHE_DOCUMENT_ROOT=/var/www/html/public
RUN sed -ri -e 's!/var/www/html!${APACHE_DOCUMENT_ROOT}!g' /etc/apache2/sites-available/*.conf \
    && sed -ri -e 's!/var/www/!${APACHE_DOCUMENT_ROOT}!g' /etc/apache2/apache2.conf /etc/apache2/conf-available/*.conf

# Ensure AllowOverride All for public/api/.htaccess routing
RUN printf '<Directory /var/www/html/public>\n    Options -Indexes +FollowSymLinks\n    AllowOverride All\n    Require all granted\n</Directory>\n' \
    > /etc/apache2/conf-available/routify.conf \
    && a2enconf routify

# PHP production defaults (overridden by env vars where applicable)
RUN printf 'expose_php = Off\ndisplay_errors = Off\nlog_errors = On\ndate.timezone = Asia/Manila\n' \
    > /usr/local/etc/php/conf.d/routify.ini

WORKDIR /var/www/html
COPY . /var/www/html

# Render / Railway inject $PORT dynamically (defaults to 80 locally)
EXPOSE 80
CMD ["sh", "-c", "PORT=${PORT:-80}; sed -i \"s/Listen 80/Listen ${PORT}/\" /etc/apache2/ports.conf; sed -i \"s/:80/:${PORT}/\" /etc/apache2/sites-available/000-default.conf; exec apache2-foreground"]
