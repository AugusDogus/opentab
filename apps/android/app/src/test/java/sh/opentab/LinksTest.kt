package sh.opentab

import org.junit.Assert.*
import org.junit.Test

class LinksTest {
    @Test fun extractsOnlyWebLinks() {
        assertEquals("https://example.org/a?b=1", webLink("read https://example.org/a?b=1 later"))
        assertNull(webLink("intent://example.org"))
        assertNull(webLink("https://user:password@example.org"))
        assertNull(webLink("http:///"))
    }

    @Test fun notificationsRequireOneCompleteWebUrl() {
        assertEquals("https://example.org/page", notificationLink("https://example.org/page"))
        assertNull(notificationLink("intent://open?redirect=https://example.org"))
        assertNull(notificationLink("https://example.org extra"))
        assertNull(notificationLink(null))
    }

    @Test fun acceptsLinksThatBrowsersSendUnescaped() {
        for (link in listOf("https://example.org/a|b?x={y}", "https://example.org/?q=a^b", "https://example.org/100%",
            "https://example.org/%zz", "https://example.org/#a#b")) {
            assertEquals(link, notificationLink(link))
        }
        for (bad in listOf("https://user@example.org/a|b", "https://user:password@example.org/{x}", "intent://example.org/a|b",
            "https://example.org/a|b extra", "https:///a|b", "https://example.org\\@evil.example/")) {
            assertNull(bad, notificationLink(bad))
        }
    }

    @Test fun onlyHttpsOriginsCanReceiveCredentials() {
        assertEquals("https://mine.workers.dev", serverOrigin(" HTTPS://MINE.workers.dev:443/ "))
        assertEquals("https://example.org:9443", serverOrigin("https://example.org:9443"))
        for (bad in listOf("http://example.org", "https://user@example.org", "https://example.org/login",
            "https://example.org?next=1", "https://example.org/#", "https://example.org:65536", "file:///tmp")) {
            assertNull(bad, serverOrigin(bad))
        }
    }

    @Test fun hashesUtf8Verifier() {
        assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", challenge("abc"))
    }
}
