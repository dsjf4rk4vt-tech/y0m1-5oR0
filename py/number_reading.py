"""
数値を、読み上げ用のひらがなに変換する。

読み上げエンジンにアラビア数字(例: 7240000)をそのまま渡すと、エンジン側の解釈で
「万」と「千」の間などに予期しない間が入ったり、文字数と発話時間が比例しなかったりする。
そこで、読み方をこちらで決めたひらがな(例: ななひゃくにじゅうよんまん)にしてから渡す。

このファイルは画面にも読み上げエンジンにも依存しない、文字列の変換だけを行う。
    to_kana(number, before_yen)  : 整数 -> ひらがなの読み
    count_morae(text)            : 文の拍(モーラ)数を数える(速度の自動計算に使う)
"""

import re


#==============================
# 読みの表
#==============================

#1〜9の読み(読み上げの慣習に合わせ、4は「よん」、7は「なな」、9は「きゅう」)
DIGIT_READINGS={
    1:"いち",2:"に",3:"さん",4:"よん",5:"ご",
    6:"ろく",7:"なな",8:"はち",9:"きゅう",
}

#「百」の読みが変わるもの(ここに無い数字は「数字の読み+ひゃく」)
HUNDRED_READINGS={1:"ひゃく",3:"さんびゃく",6:"ろっぴゃく",8:"はっぴゃく"}

#「千」の読みが変わるもの(ここに無い数字は「数字の読み+せん」)
THOUSAND_READINGS={1:"せん",3:"さんぜん",8:"はっせん"}

#4桁ごとの単位。LARGE_UNITS[k] は 10の(4k)乗 の単位(k=0 は単位なし)
LARGE_UNITS=[
    "","まん","おく","ちょう","けい","がい","じょ","じょう","こう",
    "かん","せい","さい","ごく","ごうがしゃ","あそうぎ","なゆた","ふかしぎ","むりょうたいすう",
]

#数字に付ける漢字の単位(to_digits_with_sen()で使う)。並びはLARGE_UNITSと同じ
DIGIT_UNITS=["","万","億","兆","京"]

#直前の「いち」「はち」「じゅう」が詰まる(いっちょう・はっちょう・じゅっちょう)単位
SOKUON_UNITS={"ちょう","けい","こう","かん","せい","さい"}

#上に加えて、「ろく」「ひゃく」も詰まる(ろっけい・ひゃっけい)、カ行で始まる単位
SOKUON_UNITS_K={"けい","こう","かん"}


#==============================
# 数値 -> ひらがな
#==============================

def _contract_before_unit(reading,unit):
    """単位の直前の読みを、促音(っ)に詰める。例: 「いち」+「ちょう」-> 「いっ」"""
    if unit not in SOKUON_UNITS:
        return reading
    if reading=="いち":
        return "いっ"
    if reading=="はち":
        return "はっ"
    if reading.endswith("じゅう"):
        return reading[:-1]+"っ"     #「じゅう」->「じゅっ」
    if unit in SOKUON_UNITS_K:
        if reading=="ろく":
            return "ろっ"
        if reading.endswith("ひゃく"):
            return reading[:-1]+"っ"   #「ひゃく」->「ひゃっ」
    return reading


def _read_group(group_value,unit,unit_follows=None,sen_reading=False):
    """4桁ぶん(1〜9999)の値を、後ろに付く単位まで含めて読む。
    unit_followsは、この後に単位が続くか(千を「いっせん」と読むかの判断に使う)。
    省略するとunitの有無で決める。単位を数字側に読ませるとき(to_kana_and_digits)は、
    unitを空にしつつunit_follows=Trueにする。
    sen_reading=Trueなら、後ろに単位が続いても「せん」と読む(例: せんまん)。"""
    if unit_follows is None:
        unit_follows=bool(unit)
    thousands=group_value//1000
    hundreds=group_value//100%10
    tens=group_value//10%10
    ones=group_value%10

    pieces=[]
    if thousands:
        if thousands==1 and unit_follows and not sen_reading:
            #後ろに単位が付くときの千は「いっせん」(例: いっせんまん)
            pieces.append("いっせん")
        else:
            pieces.append(THOUSAND_READINGS.get(thousands,DIGIT_READINGS[thousands]+"せん"))
    if hundreds:
        pieces.append(HUNDRED_READINGS.get(hundreds,DIGIT_READINGS[hundreds]+"ひゃく"))
    if tens:
        pieces.append("じゅう" if tens==1 else DIGIT_READINGS[tens]+"じゅう")
    if ones:
        pieces.append(DIGIT_READINGS[ones])

    pieces[-1]=_contract_before_unit(pieces[-1],unit)
    return "".join(pieces)+unit


def to_kana(number,before_yen=False,sen_reading=False):
    """0以上の整数を、ひらがなの読みにする。
    before_yen=Trueのときは、後ろに「円」が続く前提で、一の位の4を「よ」と読む(よえん)。
    単位(むりょうたいすう)を超える大きさの数はValueErrorを送出する。

    例: 7240000 -> ななひゃくにじゅうよんまん
        10000000 -> いっせんまん(sen_reading=Trueなら せんまん)
        18000000000000 -> じゅうはっちょう
    """
    if number<0:
        raise ValueError("負の数は変換できません(符号は呼び出し側で扱ってください)")
    if number==0:
        return "ぜろ"

    groups=[]   #下の4桁から順に入れる
    while number>0:
        groups.append(number%10000)
        number//=10000
    if len(groups)>len(LARGE_UNITS):
        raise ValueError("読みの単位を超える大きさの数です")

    pieces=[]
    for k in reversed(range(len(groups))):
        if groups[k]!=0:
            pieces.append(_read_group(groups[k],LARGE_UNITS[k],sen_reading=sen_reading))
    reading="".join(pieces)

    if before_yen and groups[0]%10==4:
        reading=reading[:-len("よん")]+"よ"
    return reading


def to_digits_with_sen(number):
    """アラビア数字のまま渡す数のうち、千の位の1だけを漢字の「千」にする。
    数字のままだと、11000を「いちまんいっせん」のように読む声があるため(読みは「いちまんせん」にそろえる)。

    千の位が1の区切り(4桁ごと)が1つもなければ、数字のまま返す。
    例: 11000 -> 1万千、58271034 -> 5827万千34、10000000 -> 千万、58427031 -> 58427031
    """
    groups=[]   #下の4桁から順に入れる
    rest=number
    while rest>0:
        groups.append(rest%10000)
        rest//=10000
    if len(groups)>len(DIGIT_UNITS) or not any(group//1000==1 for group in groups):
        return str(number)

    pieces=[]
    for k in reversed(range(len(groups))):
        group=groups[k]
        if group==0:
            continue
        if group//1000==1:
            below=group%1000
            group_text="千"+(str(below) if below>0 else "")
        else:
            group_text=str(group)
        pieces.append(group_text+DIGIT_UNITS[k])
    return "".join(pieces)


def to_kana_and_digits(number,max_plain_digits,sen_reading=False):
    """下のmax_plain_digits桁をアラビア数字のまま残し、それより上の位だけをひらがなにする。
    読み上げエンジンが一桁ずつ読んでしまう大きな数を、できるだけ数字読みのまま読ませるために使う。

    エンジンは数字の部分を独立した数として位取りで読むので、つなげると正しい読みになる。
    例: 12345678901234567 (下15桁を数字) -> "いっけいにせん" + "345678901234567"
        エンジンは後半を「さんびゃくよんじゅうごちょう…」と読むので、
        全体で「いっけい にせんさんびゃくよんじゅうごちょう…」になる。

    4桁の区切り(万・億・兆…)の途中で分かれるときは、その区切りの単位を数字側に読ませる。
    数字側のその区切りが0のとき(例: 1京2000兆5)は、単位をひらがな側に付ける(いっけいにせんちょう5)。
    """
    if len(str(number))<=max_plain_digits:
        return to_digits_with_sen(number) if sen_reading else str(number)

    lower=number%10**max_plain_digits
    upper_value=number-lower

    #数字側が途中まで受け持つ区切りの番号と、その区切りのうち数字側が持つ桁数
    shared_group_index,shared_digit_count=divmod(max_plain_digits,4)
    lower_part_of_shared_group=(
        (number//10**(4*shared_group_index))%10**shared_digit_count
        if shared_digit_count>0 else 0
    )

    groups=[]   #上の位の値を、下の4桁から順に区切ったもの
    while upper_value>0:
        groups.append(upper_value%10000)
        upper_value//=10000
    if len(groups)>len(LARGE_UNITS):
        raise ValueError("読みの単位を超える大きさの数です")

    pieces=[]
    for k in reversed(range(len(groups))):
        if groups[k]==0:
            continue
        if k==shared_group_index and lower_part_of_shared_group!=0:
            #この区切りの単位は数字側が読むので、ひらがな側には付けない
            pieces.append(_read_group(groups[k],"",unit_follows=True,sen_reading=sen_reading))
        else:
            pieces.append(_read_group(groups[k],LARGE_UNITS[k],sen_reading=sen_reading))

    reading="".join(pieces)
    if lower>0:
        reading+=to_digits_with_sen(lower) if sen_reading else str(lower)
    return reading


#==============================
# 拍(モーラ)数
#==============================
#速度の自動計算では、「この文を読むのにどれくらいかかるか」を拍数から見積もる。
#アラビア数字のまま文字数を数えるより、実際の発話時間にずっと近い。

#拍として数えない小さい仮名(「きゅ」「しゃ」などは2文字で1拍)
_SMALL_KANA=set("ゃゅょぁぃぅぇぉゎャュョァィゥェォヮ")

#読み上げ文に出てくる漢字の読み(拍数を数えるためだけに使う)
_KANJI_READINGS=[
    ("願いましては","ねがいましては"),
    ("ただいまの答え","ただいまのこたえ"),
    ("加えて","くわえて"),
    ("引いては","ひいては"),
    ("円","えん"),
    ("千","せん"),
    ("万","まん"),
    ("億","おく"),
    ("兆","ちょう"),
    ("京","けい"),
]


#一桁ずつ読むときの読み(拍数を数えるためだけに使う)
_SPELLED_DIGIT_READINGS={
    "0":"ぜろ","1":"いち","2":"に","3":"さん","4":"よん",
    "5":"ご","6":"ろく","7":"なな","8":"はち","9":"きゅう",
}


def spell_digits(digit_text):
    """数字の列を一桁ずつ読んだときのひらがな(例: "105" -> "いちぜろご")"""
    return "".join(_SPELLED_DIGIT_READINGS[ch] for ch in digit_text)


def to_reading(text,spelled_from_digits=None):
    """読み上げ文を、拍数を数えるためのひらがなにする。
    文中のアラビア数字もひらがなにするので、数字のまま読み上げる場合の見積もりにも使える。

    読み上げエンジンは、桁数の多い数を位取りで読まず、一桁ずつ読むことがある。
    spelled_from_digitsを指定すると、その桁数以上の数字は一桁ずつ読む前提で数える。"""
    def replace_number(match):
        digit_text=match.group()
        if spelled_from_digits is not None and len(digit_text)>=spelled_from_digits:
            return spell_digits(digit_text)
        followed_by_yen=text[match.end():match.end()+1]=="円"
        try:
            return to_kana(int(digit_text),before_yen=followed_by_yen)
        except ValueError:
            return spell_digits(digit_text)

    reading=re.sub(r"\d+",replace_number,text)
    for kanji,kana in _KANJI_READINGS:
        reading=reading.replace(kanji,kana)
    return reading


def count_morae(text,spelled_from_digits=None):
    """読み上げ文の拍数。小さい「ゃゅょ」などは前の文字と合わせて1拍とする。
    「っ」「ん」「ー」は1拍として数える。spelled_from_digitsはto_reading()と同じ。"""
    return sum(1 for ch in to_reading(text,spelled_from_digits) if ch not in _SMALL_KANA)
