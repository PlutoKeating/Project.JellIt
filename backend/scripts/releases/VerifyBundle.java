import java.io.*;
import java.security.MessageDigest;
import java.util.*;
import java.util.jar.*;

class VerifyBundle {
    public static void main(String[] args) throws Exception {
        try (var jar = new JarFile(new File(args[0]), true)) {
            var seen = new HashSet<String>();
            int signed = 0;
            for (var entry : Collections.list(jar.entries())) {
                String name = entry.getName();
                if (!seen.add(name)) throw new SecurityException("duplicate bundle entry");
                if (entry.isDirectory() || name.matches("(?i)META-INF/(MANIFEST\\.MF|[^/]+\\.(SF|RSA|DSA|EC))")) continue;
                try (var in = jar.getInputStream(entry)) { in.transferTo(OutputStream.nullOutputStream()); }
                var signers = entry.getCodeSigners();
                if (signers == null || signers.length != 1) throw new SecurityException("unsigned or multiply signed bundle entry: " + name);
                var cert = signers[0].getSignerCertPath().getCertificates().get(0);
                var digest = MessageDigest.getInstance("SHA-256").digest(cert.getEncoded());
                if (!HexFormat.of().formatHex(digest).equals(args[1])) throw new SecurityException("unexpected AAB signer");
                signed++;
            }
            if (signed == 0) throw new SecurityException("no signed entries");
        }
    }
}
