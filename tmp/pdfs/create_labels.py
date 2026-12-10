from pathlib import Path
from reportlab.pdfgen import canvas
from reportlab.lib.pagesizes import A4
from reportlab.lib.colors import HexColor, Color
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from pypdf import PdfReader

root = Path('/Users/qichengwen/My_App_UI/Argus')
out = root / 'output/pdf/A4-分类标签.pdf'
pdfmetrics.registerFont(TTFont('LabelChinese', '/System/Library/Fonts/STHeiti Medium.ttc', subfontIndex=1))
W, H = A4
c = canvas.Canvas(str(out), pagesize=A4, pageCompression=1)
c.setTitle('A4 分类标签：食品、书法、电子产品')
c.setAuthor('')
c.setSubject('A4 纵向，三等分分类标签')

def apple():
    p = c.beginPath()
    p.moveTo(0, 14)
    p.curveTo(-10, 22, -27, 16, -25, -2)
    p.curveTo(-24, -15, -15, -27, -7, -24)
    p.curveTo(-2, -22, 2, -22, 7, -24)
    p.curveTo(15, -27, 24, -15, 25, -2)
    p.curveTo(27, 16, 10, 22, 0, 14)
    c.drawPath(p, stroke=1, fill=0)
    p = c.beginPath()
    p.moveTo(0, 14)
    p.curveTo(-1, 22, 0, 28, 5, 32)
    c.drawPath(p)
    p = c.beginPath()
    p.moveTo(3, 23)
    p.curveTo(6, 34, 17, 36, 24, 33)
    p.curveTo(21, 23, 12, 20, 3, 23)
    c.drawPath(p, stroke=1, fill=0)
    p = c.beginPath()
    p.moveTo(-16, 7)
    p.curveTo(-19, 3, -19, -1, -17, -5)
    c.drawPath(p)

def brush():
    c.saveState()
    c.translate(0, 0)
    c.rotate(-36)
    c.roundRect(-4, 0, 8, 38, 3, stroke=1, fill=0)
    c.roundRect(-5, -7, 10, 8, 1, stroke=1, fill=0)
    p = c.beginPath()
    p.moveTo(-5, -7)
    p.curveTo(-13, -16, -7, -23, 0, -29)
    p.curveTo(-1, -18, 12, -20, 5, -7)
    p.close()
    c.drawPath(p, stroke=1, fill=0)
    c.restoreState()
    p = c.beginPath()
    p.moveTo(-27, -30)
    p.curveTo(-16, -27, -4, -33, 8, -30)
    p.curveTo(15, -28, 22, -29, 27, -30)
    c.drawPath(p)

def devices():
    c.roundRect(-29, -7, 45, 34, 3, stroke=1, fill=0)
    c.line(-24, 21, 11, 21)
    p = c.beginPath()
    p.moveTo(-29, -7)
    p.lineTo(-36, -18)
    p.curveTo(-37, -20, -34, -22, -31, -22)
    p.lineTo(23, -22)
    p.curveTo(26, -22, 28, -20, 26, -18)
    p.lineTo(19, -7)
    p.close()
    c.drawPath(p, stroke=1, fill=0)
    c.line(-11, -16, 2, -16)
    c.setFillColor(HexColor('#F7FAFE'))
    c.roundRect(12, -15, 21, 39, 3, stroke=1, fill=1)
    c.line(18, 18, 27, 18)
    c.circle(22.5, -9, 0.9, stroke=0, fill=1)
    c.line(20, -9, 25, -9)

rows = [
    ('食品', '#346C4B', '#F5F9F3', '#C5D9C8', apple),
    ('书法', '#7C5035', '#FCF8F1', '#E2D0BB', brush),
    ('电子产品', '#365F89', '#F5F8FC', '#C7D6E8', devices),
]
third = H / 3
for i, (title, ink, bg, border, icon) in enumerate(rows):
    y0 = H - (i + 1) * third
    cy = y0 + third / 2
    c.setFillColor(HexColor(bg))
    c.setStrokeColor(HexColor(border))
    c.setLineWidth(0.8)
    c.roundRect(19, y0 + 16, W - 38, third - 32, 12, fill=1, stroke=1)
    c.setFillColor(Color(1, 1, 1))
    c.circle(W / 2, cy + 40, 43, stroke=0, fill=1)
    c.saveState()
    c.translate(W / 2, cy + 40)
    c.setStrokeColor(HexColor(ink))
    c.setFillColor(HexColor(ink))
    c.setLineWidth(2.25)
    c.setLineCap(1)
    c.setLineJoin(1)
    c.scale(0.88, 0.88)
    icon()
    c.restoreState()
    c.setFillColor(HexColor(ink))
    size = 58
    tracking = 10 if len(title) == 2 else 5
    width = pdfmetrics.stringWidth(title, 'LabelChinese', size) + tracking * (len(title) - 1)
    t = c.beginText((W - width) / 2, cy - 61)
    t.setFont('LabelChinese', size)
    t.setCharSpace(tracking)
    t.textOut(title)
    c.drawText(t)

# Two precise cut lines divide the sheet into three 210 x 99 mm labels.
c.setLineWidth(0.45)
c.setStrokeColor(HexColor('#ADB2B6'))
c.setDash(3, 4)
for y in (third, 2 * third):
    c.line(12, y, W - 12, y)
c.setDash()
c.showPage()
c.save()
reader = PdfReader(str(out))
assert len(reader.pages) == 1
page = reader.pages[0]
assert abs(float(page.mediabox.width) - W) < .01
assert abs(float(page.mediabox.height) - H) < .01
text = page.extract_text()
for title, *_ in rows:
    assert title in text, repr(text)
print(out)
print('Validated: 1 A4 page; three 210 x 99 mm sections; all category text present.')
