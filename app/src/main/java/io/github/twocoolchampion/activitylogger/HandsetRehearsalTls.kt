package io.github.twocoolchampion.activitylogger

import android.content.Context
import java.net.Proxy
import java.net.URL
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.Locale
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

internal class HandsetRehearsalTls(context: Context) {
    private val preferences = context.getSharedPreferences("handset-rehearsal-tls", Context.MODE_PRIVATE)

    fun remember(origin: String, fingerprint: String) {
        val pin = fingerprint.trim().lowercase(Locale.ROOT)
        require(stagingSecretPattern.matches(pin)) { "Enter the 64-character certificate fingerprint shown by the rehearsal host." }
        check(preferences.edit().putString("origin", origin).putString("pin", pin).commit())
    }

    fun pinFor(origin: String): String {
        check(preferences.getString("origin", null) == origin) { "The rehearsal certificate belongs to a different local origin." }
        return checkNotNull(preferences.getString("pin", null)) { "The rehearsal certificate fingerprint is missing." }
    }
}

internal fun openStagingHttps(connection: FixtureConnection, path: String, certificatePin: String? = null): HttpsURLConnection {
    val url = URL("${connection.origin}$path")
    val http = (if (BuildConfig.ENABLE_HANDSET_REHEARSAL) url.openConnection(Proxy.NO_PROXY)
        else url.openConnection()) as HttpsURLConnection
    if (BuildConfig.ENABLE_HANDSET_REHEARSAL) {
        check(url.host == "127.0.0.1" && url.port in 1..65535)
        val pin = checkNotNull(certificatePin)
        check(stagingSecretPattern.matches(pin))
        val expected = ByteArray(32) { index -> pin.substring(index * 2, index * 2 + 2).toInt(16).toByte() }
        val trust = object : X509TrustManager {
            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()

            override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                throw CertificateException("Client certificates are unavailable in the handset rehearsal.")
            }

            override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                val leaf = chain?.firstOrNull() ?: throw CertificateException("The rehearsal host certificate is missing.")
                leaf.checkValidity()
                val actual = MessageDigest.getInstance("SHA-256").digest(leaf.encoded)
                if (!MessageDigest.isEqual(actual, expected)) {
                    throw CertificateException("The rehearsal host certificate fingerprint does not match.")
                }
            }
        }
        // Use the installation's chosen fingerprint for this connection only. HTTPS keeps its default hostname verification.
        http.sslSocketFactory = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }.socketFactory
    }
    return http
}
