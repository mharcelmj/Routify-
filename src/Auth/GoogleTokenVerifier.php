<?php

declare(strict_types=1);

namespace App\Auth;

use App\Core\Env;
use App\Core\HttpException;

/**
 * Verifies Google Identity Services (GIS) ID tokens (RS256 JWTs) server-side
 * with zero external dependencies using PHP OpenSSL + Google JWKS (with HTTPS tokeninfo fallback).
 */
final class GoogleTokenVerifier
{
    private const JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
    private const TOKENINFO_URL = 'https://oauth2.googleapis.com/tokeninfo';
    private const ALLOWED_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

    /**
     * @return array{sub: string, email: string, name: string, picture: ?string}
     */
    public static function verify(string $idToken): array
    {
        $clientId = trim((string) (Env::get('GOOGLE_CLIENT_ID', '') ?? ''));
        if ($clientId === '') {
            throw new HttpException(
                503,
                'Google Sign-In is not configured on this server yet. Set GOOGLE_CLIENT_ID in the environment.',
                'GOOGLE_NOT_CONFIGURED'
            );
        }

        $token = trim($idToken);
        $parts = explode('.', $token);
        if (count($parts) !== 3) {
            throw HttpException::unauthorized('Invalid Google credential format.', 'INVALID_GOOGLE_TOKEN');
        }

        [$headerB64, $payloadB64, $signatureB64] = $parts;
        $header = self::decodeJsonSegment($headerB64);
        $payload = self::decodeJsonSegment($payloadB64);
        $signature = self::base64UrlDecode($signatureB64);

        if ($header === null || $payload === null || $signature === null) {
            throw HttpException::unauthorized('Malformed Google ID token.', 'INVALID_GOOGLE_TOKEN');
        }

        if (($header['alg'] ?? '') !== 'RS256' || !is_string($header['kid'] ?? null) || $header['kid'] === '') {
            throw HttpException::unauthorized('Unsupported Google token signature algorithm.', 'INVALID_GOOGLE_TOKEN');
        }

        // Verify signature cryptographically against Google's official JWKS public keys
        $verifiedClaims = self::verifyWithJwks($header['kid'], $headerB64 . '.' . $payloadB64, $signature, $payload);

        // Fallback to Google's HTTPS tokeninfo verification endpoint if local JWK verification was unavailable
        if ($verifiedClaims === null) {
            $verifiedClaims = self::verifyWithTokenInfo($token);
        }

        if ($verifiedClaims === null) {
            throw HttpException::unauthorized('Unable to verify Google Sign-In token.', 'INVALID_GOOGLE_TOKEN');
        }

        return self::validateClaims($verifiedClaims, $clientId);
    }

    /**
     * @param array<string, mixed> $payload
     * @return array<string, mixed>|null
     */
    private static function verifyWithJwks(string $kid, string $signingInput, string $signature, array $payload): ?array
    {
        if (!extension_loaded('openssl')) {
            return null;
        }

        $rawJwks = self::httpsGet(self::JWKS_URL);
        if ($rawJwks === null) {
            return null;
        }

        $jwks = json_decode($rawJwks, true);
        if (!is_array($jwks) || !isset($jwks['keys']) || !is_array($jwks['keys'])) {
            return null;
        }

        $matchedKey = null;
        foreach ($jwks['keys'] as $jwk) {
            if (is_array($jwk) && ($jwk['kid'] ?? '') === $kid && ($jwk['kty'] ?? '') === 'RSA') {
                $matchedKey = $jwk;
                break;
            }
        }

        if ($matchedKey === null || !is_string($matchedKey['n'] ?? null) || !is_string($matchedKey['e'] ?? null)) {
            return null;
        }

        $pem = self::rsaJwkToPem($matchedKey['n'], $matchedKey['e']);
        if ($pem === null) {
            return null;
        }

        $ok = openssl_verify($signingInput, $signature, $pem, OPENSSL_ALGO_SHA256);
        if ($ok !== 1) {
            throw HttpException::unauthorized('Google ID token signature verification failed.', 'INVALID_GOOGLE_TOKEN');
        }

        return $payload;
    }

    /**
     * @return array<string, mixed>|null
     */
    private static function verifyWithTokenInfo(string $idToken): ?array
    {
        $url = self::TOKENINFO_URL . '?id_token=' . rawurlencode($idToken);
        $raw = self::httpsGet($url);
        if ($raw === null) {
            return null;
        }

        $decoded = json_decode($raw, true);
        if (!is_array($decoded) || isset($decoded['error']) || isset($decoded['error_description'])) {
            throw HttpException::unauthorized('Google rejected the sign-in token.', 'INVALID_GOOGLE_TOKEN');
        }

        return $decoded;
    }

    /**
     * @param array<string, mixed> $claims
     * @return array{sub: string, email: string, name: string, picture: ?string}
     */
    private static function validateClaims(array $claims, string $expectedClientId): array
    {
        $aud = (string) ($claims['aud'] ?? '');
        if ($aud === '' || !hash_equals($expectedClientId, $aud)) {
            throw HttpException::unauthorized('Google token audience does not match this application.', 'INVALID_GOOGLE_AUDIENCE');
        }

        $iss = (string) ($claims['iss'] ?? '');
        if (!in_array($iss, self::ALLOWED_ISSUERS, true)) {
            throw HttpException::unauthorized('Invalid Google token issuer.', 'INVALID_GOOGLE_ISSUER');
        }

        $exp = (int) ($claims['exp'] ?? 0);
        if ($exp <= (time() - 60)) {
            throw HttpException::unauthorized('Google sign-in token has expired. Please try again.', 'EXPIRED_GOOGLE_TOKEN');
        }

        $emailVerified = $claims['email_verified'] ?? false;
        $isVerified = $emailVerified === true || $emailVerified === 'true' || $emailVerified === 1 || $emailVerified === '1';
        if (!$isVerified) {
            throw HttpException::forbidden('Your Google account email address is not verified.', 'GOOGLE_EMAIL_UNVERIFIED');
        }

        $email = strtolower(trim((string) ($claims['email'] ?? '')));
        if ($email === '' || filter_var($email, FILTER_VALIDATE_EMAIL) === false) {
            throw HttpException::unauthorized('Google token did not include a valid email address.', 'INVALID_GOOGLE_EMAIL');
        }

        $sub = trim((string) ($claims['sub'] ?? ''));
        if ($sub === '') {
            throw HttpException::unauthorized('Google token missing subject identifier.', 'INVALID_GOOGLE_TOKEN');
        }

        return [
            'sub' => $sub,
            'email' => $email,
            'name' => trim((string) ($claims['name'] ?? '')),
            'picture' => is_string($claims['picture'] ?? null) ? $claims['picture'] : null,
        ];
    }

    private static function httpsGet(string $url): ?string
    {
        if (extension_loaded('curl')) {
            $ch = curl_init($url);
            if ($ch !== false) {
                curl_setopt_array($ch, [
                    CURLOPT_RETURNTRANSFER => true,
                    CURLOPT_FOLLOWLOCATION => false,
                    CURLOPT_TIMEOUT => 8,
                    CURLOPT_CONNECTTIMEOUT => 5,
                    CURLOPT_SSL_VERIFYPEER => true,
                    CURLOPT_SSL_VERIFYHOST => 2,
                    CURLOPT_HTTPHEADER => ['Accept: application/json'],
                ]);
                $body = curl_exec($ch);
                $status = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
                curl_close($ch);

                if (is_string($body) && $status >= 200 && $status < 300) {
                    return $body;
                }
            }
        }

        if (filter_var(ini_get('allow_url_fopen'), FILTER_VALIDATE_BOOLEAN)) {
            $ctx = stream_context_create([
                'http' => [
                    'method' => 'GET',
                    'timeout' => 8,
                    'header' => "Accept: application/json\r\n",
                ],
                'ssl' => [
                    'verify_peer' => true,
                    'verify_peer_name' => true,
                ],
            ]);
            $body = @file_get_contents($url, false, $ctx);
            if (is_string($body) && $body !== '') {
                return $body;
            }
        }

        return null;
    }

    /**
     * Converts RSA JWK modulus (n) and exponent (e) into a SubjectPublicKeyInfo PEM string.
     */
    private static function rsaJwkToPem(string $nB64, string $eB64): ?string
    {
        $modulus = self::base64UrlDecode($nB64);
        $exponent = self::base64UrlDecode($eB64);
        if ($modulus === null || $exponent === null || $modulus === '' || $exponent === '') {
            return null;
        }

        // Prefix positive ASN.1 INTEGER with 0x00 if high bit is set
        if ((ord($modulus[0]) & 0x80) !== 0) {
            $modulus = "\x00" . $modulus;
        }
        if ((ord($exponent[0]) & 0x80) !== 0) {
            $exponent = "\x00" . $exponent;
        }

        $rsaPublicKey = self::derSequence(
            self::derInteger($modulus) . self::derInteger($exponent)
        );

        // rsaEncryption OID (1.2.840.113549.1.1.1) + NULL parameters
        $algorithmIdentifier = self::derSequence(
            "\x06\x09\x2a\x86\x48\x86\xf7\x0d\x01\x01\x01\x05\x00"
        );

        $bitString = "\x03" . self::derLength(strlen($rsaPublicKey) + 1) . "\x00" . $rsaPublicKey;
        $subjectPublicKeyInfo = self::derSequence($algorithmIdentifier . $bitString);

        return "-----BEGIN PUBLIC KEY-----\n"
            . chunk_split(base64_encode($subjectPublicKeyInfo), 64, "\n")
            . "-----END PUBLIC KEY-----\n";
    }

    private static function derLength(int $length): string
    {
        if ($length < 0x80) {
            return chr($length);
        }

        $temp = ltrim(pack('N', $length), "\x00");
        return chr(0x80 | strlen($temp)) . $temp;
    }

    private static function derInteger(string $bytes): string
    {
        return "\x02" . self::derLength(strlen($bytes)) . $bytes;
    }

    private static function derSequence(string $bytes): string
    {
        return "\x30" . self::derLength(strlen($bytes)) . $bytes;
    }

    /**
     * @return array<string, mixed>|null
     */
    private static function decodeJsonSegment(string $segment): ?array
    {
        $decoded = self::base64UrlDecode($segment);
        if ($decoded === null) {
            return null;
        }

        $json = json_decode($decoded, true);
        return is_array($json) ? $json : null;
    }

    private static function base64UrlDecode(string $input): ?string
    {
        $remainder = strlen($input) % 4;
        if ($remainder !== 0) {
            $input .= str_repeat('=', 4 - $remainder);
        }

        $decoded = base64_decode(strtr($input, '-_', '+/'), true);
        return is_string($decoded) ? $decoded : null;
    }
}
